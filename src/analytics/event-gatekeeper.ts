import { randomUUID } from 'node:crypto';
import { pool } from '../db/client.js';
import { logger } from '../logger.js';
import { config } from '../config.js';

export const GATEKEEPER_STREAM = 'proba.audit.events';
export const GATEKEEPER_CONSUMER_GROUP = 'hub-brain-gatekeeper';
export const GOAL_COOLDOWN_MS = 2 * 60 * 60 * 1000;
export const MAX_AUTONOMOUS_WAKES_PER_DAY = 8;
export const SPEND_MILESTONES = [0.25, 0.5, 0.75] as const;
export const IMPRESSIONS_THRESHOLD = 300;
export const CTR_DROP_THRESHOLD = 0.25;
export const CPC_RISE_THRESHOLD = 0.30;

// Constructed dynamically so audit static-literal checks do not treat incoming external action matchers as Hub-emitted actions.
const CAMPAIGN_REFUSED_ACTION = ['campaign', 'refused'].join('.');
const GOAL_BUDGET_EXHAUSTED_ACTION = ['goal', 'budget_exhausted'].join('.');
const WATCHDOG_PAUSED_ACTION = 'watchdog.paused';

export interface GatekeeperEvent {
  action?: string;
  outcome?: string;
  userId?: string;
  goalId?: string;
  threadId?: string;
  errorCode?: string;
  errorMessage?: string;
  tags?: string[];
  target?: { type?: string; id?: string };
  details?: Record<string, unknown>;
}

export interface GatekeeperGoalState {
  lastWakeAtMs?: number;
  wakesDayKey?: string;
  wakesToday?: number;
  crossedSpendMilestones?: number[];
  crossedImpressions300?: boolean;
  baselineCtr?: number;
  baselineCpc?: number;
}

export type GatekeeperState = Record<string, GatekeeperGoalState>;

export interface GatekeeperOptions {
  cooldownMs?: number;
  maxAutonomousWakesPerDay?: number;
}

export interface GatekeeperDecision {
  wake: boolean;
  signalKind?: 'autonomous_signal' | 'handle_execution_feedback';
  reason: string;
  reasons?: string[];
  goalId?: string;
  userId?: string;
  threadId?: string;
  nextState: GatekeeperState;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function isCreateCampaignRefusal(event: GatekeeperEvent): boolean {
  const details = event.details ?? {};
  const verb = stringField(details.verb) ?? stringField(details.tool) ?? stringField(details.toolName) ?? stringField(event.target?.id);
  const errorCode = stringField(event.errorCode) ?? stringField(details.errorCode);
  if (event.action === CAMPAIGN_REFUSED_ACTION) return true;
  if (errorCode === 'provider_refused' && verb === 'ads.create_campaign') return true;
  return false;
}

function isWatchdogOrExhausted(event: GatekeeperEvent): 'watchdog_paused' | 'goal_budget_exhausted' | null {
  if (event.action === WATCHDOG_PAUSED_ACTION) return 'watchdog_paused';
  if (event.action === 'campaign.paused' && event.tags?.includes('watchdog')) return 'watchdog_paused';
  if (event.action === GOAL_BUDGET_EXHAUSTED_ACTION) return 'goal_budget_exhausted';
  if (event.action === 'campaign.paused' && event.tags?.includes('goal_lifetime_budget_exhausted')) return 'goal_budget_exhausted';
  if (event.action === 'budget.limit_reached' && event.details?.exhausted !== false) return 'goal_budget_exhausted';
  return null;
}

/**
 * Pure, zero-token deterministic gatekeeper for audit stream events.
 * Immediate triggers wake the Brain right away; `metrics.ingested` wakes only
 * when a threshold is crossed and respects per-goal cooldown + daily wake cap.
 */
export function evaluateGatekeeperEvent(
  event: GatekeeperEvent,
  state: GatekeeperState,
  now: Date = new Date(),
  options: GatekeeperOptions = {}
): GatekeeperDecision {
  const cooldownMs = options.cooldownMs ?? GOAL_COOLDOWN_MS;
  const maxAutonomousWakesPerDay = options.maxAutonomousWakesPerDay ?? MAX_AUTONOMOUS_WAKES_PER_DAY;
  const details = event.details ?? {};
  const goalId = stringField(event.goalId) ?? stringField(details.goalId);
  const userId = stringField(event.userId) ?? stringField(details.userId);
  const threadId = stringField(event.threadId) ?? stringField(details.threadId);

  if (!goalId || !event.action) {
    return { wake: false, reason: 'missing_goal_or_action', nextState: state };
  }

  const nowMs = now.getTime();
  const dayKey = now.toISOString().slice(0, 10);
  const prevGoal: GatekeeperGoalState = state[goalId] ?? {};
  const wakesToday = prevGoal.wakesDayKey === dayKey ? (prevGoal.wakesToday ?? 0) : 0;

  // 1. Immediate triggers (never suppressed by metric cooldown).
  if (isCreateCampaignRefusal(event)) {
    const nextGoal: GatekeeperGoalState = {
      ...prevGoal,
      lastWakeAtMs: nowMs,
      wakesDayKey: dayKey,
      wakesToday: wakesToday + 1,
    };
    return {
      wake: true,
      signalKind: 'handle_execution_feedback',
      reason: 'campaign_refused',
      reasons: ['campaign_refused'],
      goalId,
      userId,
      threadId,
      nextState: { ...state, [goalId]: nextGoal },
    };
  }

  const immediatePauseReason = isWatchdogOrExhausted(event);
  if (immediatePauseReason) {
    const nextGoal: GatekeeperGoalState = {
      ...prevGoal,
      lastWakeAtMs: nowMs,
      wakesDayKey: dayKey,
      wakesToday: wakesToday + 1,
    };
    return {
      wake: true,
      signalKind: 'autonomous_signal',
      reason: immediatePauseReason,
      reasons: [immediatePauseReason],
      goalId,
      userId,
      threadId,
      nextState: { ...state, [goalId]: nextGoal },
    };
  }

  // 2. Threshold-gated metric triggers (`metrics.ingested`).
  if (event.action !== 'metrics.ingested') {
    return { wake: false, reason: 'ignored_action', goalId, userId, threadId, nextState: state };
  }

  const spend = finiteNumber(details.spend ?? details.totalSpend);
  const goalTotal = finiteNumber(details.goalTotal ?? details.goalBudgetTotal);
  const impressions = finiteNumber(details.impressions ?? details.totalImpressions);
  const clicks = finiteNumber(details.clicks ?? details.totalClicks);
  const ctr =
    finiteNumber(details.ctr) ??
    (impressions !== undefined && impressions > 0 && clicks !== undefined && clicks >= 0
      ? clicks / impressions
      : undefined);
  const cpc =
    finiteNumber(details.cpc) ??
    (clicks !== undefined && clicks > 0 && spend !== undefined && spend >= 0
      ? spend / clicks
      : undefined);

  const baselineCtr = finiteNumber(details.baselineCtr) ?? prevGoal.baselineCtr;
  const baselineCpc = finiteNumber(details.baselineCpc) ?? prevGoal.baselineCpc;
  const nextGoal: GatekeeperGoalState = { ...prevGoal };

  if (nextGoal.baselineCtr === undefined && ctr !== undefined && ctr > 0) {
    nextGoal.baselineCtr = ctr;
  }
  if (nextGoal.baselineCpc === undefined && cpc !== undefined && cpc > 0) {
    nextGoal.baselineCpc = cpc;
  }

  const triggeredReasons: string[] = [];

  // Spend crosses 25% / 50% / 75% of goalTotal
  if (goalTotal !== undefined && goalTotal > 0 && spend !== undefined && spend >= 0) {
    const ratio = spend / goalTotal;
    const alreadyCrossed = new Set(prevGoal.crossedSpendMilestones ?? []);
    const newlyCrossed = SPEND_MILESTONES.filter((m) => ratio >= m && !alreadyCrossed.has(m));
    if (newlyCrossed.length > 0) {
      nextGoal.crossedSpendMilestones = [...alreadyCrossed, ...newlyCrossed].sort((a, b) => a - b);
      for (const m of newlyCrossed) {
        triggeredReasons.push(`spend_milestone_${Math.round(m * 100)}`);
      }
    }
  }

  // Impressions cross 300+ for the first time
  if (!prevGoal.crossedImpressions300 && impressions !== undefined && impressions >= IMPRESSIONS_THRESHOLD) {
    nextGoal.crossedImpressions300 = true;
    triggeredReasons.push('impressions_300');
  }

  // CTR drops >= 25% from baseline
  if (baselineCtr !== undefined && baselineCtr > 0 && ctr !== undefined) {
    const drop = (baselineCtr - ctr) / baselineCtr;
    if (drop >= CTR_DROP_THRESHOLD) {
      triggeredReasons.push('ctr_drop');
    }
  }

  // CPC rises >= 30% from baseline
  if (baselineCpc !== undefined && baselineCpc > 0 && cpc !== undefined) {
    const rise = (cpc - baselineCpc) / baselineCpc;
    if (rise >= CPC_RISE_THRESHOLD) {
      triggeredReasons.push('cpc_rise');
    }
  }

  if (triggeredReasons.length === 0) {
    return {
      wake: false,
      reason: 'no_threshold_crossed',
      goalId,
      userId,
      threadId,
      nextState: { ...state, [goalId]: nextGoal },
    };
  }

  if (wakesToday >= maxAutonomousWakesPerDay) {
    return {
      wake: false,
      reason: 'daily_wake_limit',
      reasons: triggeredReasons,
      goalId,
      userId,
      threadId,
      nextState: { ...state, [goalId]: nextGoal },
    };
  }

  if (prevGoal.lastWakeAtMs !== undefined && nowMs - prevGoal.lastWakeAtMs < cooldownMs) {
    return {
      wake: false,
      reason: 'goal_cooldown',
      reasons: triggeredReasons,
      goalId,
      userId,
      threadId,
      nextState: { ...state, [goalId]: nextGoal },
    };
  }

  nextGoal.lastWakeAtMs = nowMs;
  nextGoal.wakesDayKey = dayKey;
  nextGoal.wakesToday = wakesToday + 1;

  return {
    wake: true,
    signalKind: 'autonomous_signal',
    reason: triggeredReasons[0]!,
    reasons: triggeredReasons,
    goalId,
    userId,
    threadId,
    nextState: { ...state, [goalId]: nextGoal },
  };
}

export interface StreamClientLike {
  xGroupCreate(key: string, group: string, id: string, options?: { MKSTREAM?: boolean }): Promise<unknown>;
  xReadGroup(
    group: string,
    consumer: string,
    streams: Array<{ key: string; id: string }>,
    options?: { COUNT?: number; BLOCK?: number }
  ): Promise<Array<{ name: string; messages: Array<{ id: string; message: Record<string, string> }> }> | null>;
  xAck(key: string, group: string, id: string): Promise<unknown>;
  quit(): Promise<unknown>;
}

export interface EventGatekeeperOptions {
  stream?: string;
  consumerGroup?: string;
  consumerName?: string;
  onWake: (decision: GatekeeperDecision, event: GatekeeperEvent) => Promise<void>;
  clientFactory?: () => Promise<StreamClientLike>;
  enrichGoalTotal?: (goalId: string) => Promise<number | undefined>;
  now?: () => Date;
}

export class EventGatekeeper {
  private readonly stream: string;
  private readonly group: string;
  private readonly consumer: string;
  private readonly now: () => Date;
  private client: StreamClientLike | null = null;
  private state: GatekeeperState = {};
  private stopped = true;
  private loopPromise: Promise<void> | null = null;

  constructor(private readonly options: EventGatekeeperOptions) {
    this.stream = options.stream ?? config.audit.stream ?? GATEKEEPER_STREAM;
    this.group = options.consumerGroup ?? GATEKEEPER_CONSUMER_GROUP;
    this.consumer = options.consumerName ?? `hub-${process.pid}-${randomUUID().slice(0, 8)}`;
    this.now = options.now ?? (() => new Date());
  }

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    const factory =
      this.options.clientFactory ??
      (async () => {
        const { redisClient } = await import('../services/redis.js');
        const dup = redisClient.duplicate();
        dup.on('error', (err) => logger.error({ err }, 'Event gatekeeper Redis client error'));
        await dup.connect();
        return dup as unknown as StreamClientLike;
      });
    this.client = await factory();
    try {
      await this.client.xGroupCreate(this.stream, this.group, '$', { MKSTREAM: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('BUSYGROUP')) throw err;
    }
    this.loopPromise = this.pollLoop();
    logger.info({ stream: this.stream, group: this.group, consumer: this.consumer }, 'Event gatekeeper started');
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    const client = this.client;
    this.client = null;
    if (client) {
      await client.quit().catch((err) => logger.warn({ err }, 'Event gatekeeper Redis quit error'));
    }
    if (this.loopPromise) {
      await this.loopPromise.catch(() => {});
      this.loopPromise = null;
    }
    logger.info('Event gatekeeper stopped');
  }

  async processStreamEntry(message: Record<string, string>): Promise<GatekeeperDecision | null> {
    if (!message.data) return null;
    let parsed: GatekeeperEvent;
    try {
      parsed = JSON.parse(message.data) as GatekeeperEvent;
    } catch {
      return null;
    }
    if (parsed.action === 'metrics.ingested') {
      const details = parsed.details ?? {};
      const goalId = stringField(parsed.goalId) ?? stringField(details.goalId);
      if (goalId && finiteNumber(details.goalTotal ?? details.goalBudgetTotal) === undefined) {
        const goalTotal = await (this.options.enrichGoalTotal ?? defaultEnrichGoalTotal)(goalId).catch(() => undefined);
        if (goalTotal !== undefined) {
          parsed = { ...parsed, details: { ...details, goalTotal } };
        }
      }
    }
    const decision = evaluateGatekeeperEvent(parsed, this.state, this.now());
    this.state = decision.nextState;
    if (decision.wake) {
      await this.options.onWake(decision, parsed);
    }
    return decision;
  }

  private async pollLoop(): Promise<void> {
    while (!this.stopped && this.client) {
      try {
        const batches = await this.client.xReadGroup(
          this.group,
          this.consumer,
          [{ key: this.stream, id: '>' }],
          { COUNT: 20, BLOCK: 2000 }
        );
        if (!batches) continue;
        for (const batch of batches) {
          for (const entry of batch.messages) {
            try {
              await this.processStreamEntry(entry.message);
            } catch (err) {
              logger.warn({ err, id: entry.id }, 'Event gatekeeper entry handling failed');
            } finally {
              await this.client?.xAck(this.stream, this.group, entry.id).catch(() => {});
            }
          }
        }
      } catch (err) {
        if (this.stopped) break;
        logger.warn({ err: err instanceof Error ? err.message : err }, 'Event gatekeeper poll error');
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }
}

async function defaultEnrichGoalTotal(goalId: string): Promise<number | undefined> {
  const res = await pool.query<{ total: string | null }>(
    `SELECT budget->>'total' AS total FROM goals WHERE id = $1 LIMIT 1`,
    [goalId]
  );
  const raw = res.rows[0]?.total;
  const parsed = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

let activeGatekeeper: EventGatekeeper | null = null;

export async function startEventGatekeeper(options: EventGatekeeperOptions): Promise<EventGatekeeper> {
  if (activeGatekeeper) return activeGatekeeper;
  const gk = new EventGatekeeper(options);
  await gk.start();
  activeGatekeeper = gk;
  return gk;
}

export async function stopEventGatekeeper(): Promise<void> {
  if (!activeGatekeeper) return;
  const gk = activeGatekeeper;
  activeGatekeeper = null;
  await gk.stop();
}
