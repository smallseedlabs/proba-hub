import { randomUUID } from 'node:crypto';
import { logger } from '../logger.js';

export const GOAL_PLANNER_STREAM = 'proba.goal.planner';
export const GOAL_PLANNER_CONSUMER_GROUP = 'hub-goal-planner';

export interface GoalPlannerJob {
  workspaceId: string;
  userId: string;
  goalId: string;
  threadId: string;
  reason: string;
}

export interface GoalPlannerStreamClient {
  xAdd?(key: string, id: string, message: Record<string, string>): Promise<unknown>;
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

export interface EnqueueGoalPlanOptions {
  stream?: string;
  client?: { xAdd(key: string, id: string, message: Record<string, string>): Promise<unknown> };
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export function parseGoalPlannerJob(raw: unknown): GoalPlannerJob | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const workspaceId = nonEmptyString(r.workspaceId);
  const userId = nonEmptyString(r.userId);
  const goalId = nonEmptyString(r.goalId);
  const threadId = nonEmptyString(r.threadId);
  const reason = nonEmptyString(r.reason);
  if (!workspaceId || !userId || !goalId || !threadId || !reason) return null;
  return { workspaceId, userId, goalId, threadId, reason };
}

/**
 * Enqueue a deferred goal-planning job onto the `proba.goal.planner` Redis Stream
 * when synchronous planning times out or defers for deep research/training.
 */
export async function enqueueGoalPlan(
  job: GoalPlannerJob,
  options: EnqueueGoalPlanOptions = {}
): Promise<string> {
  const valid = parseGoalPlannerJob(job);
  if (!valid) {
    throw new Error('Invalid GoalPlannerJob: workspaceId, userId, goalId, threadId, and reason are required');
  }
  const stream = options.stream ?? GOAL_PLANNER_STREAM;
  const client =
    options.client ??
    (await import('../services/redis.js')).redisClient;
  const id = await client.xAdd(stream, '*', { data: JSON.stringify(valid) });
  return String(id);
}

export interface GoalPlannerQueueOptions {
  stream?: string;
  consumerGroup?: string;
  consumerName?: string;
  onPlan: (job: GoalPlannerJob) => Promise<void>;
  onError?: (job: GoalPlannerJob, error: unknown) => Promise<void>;
  clientFactory?: () => Promise<GoalPlannerStreamClient>;
}

export class GoalPlannerQueue {
  private readonly stream: string;
  private readonly group: string;
  private readonly consumer: string;
  private client: GoalPlannerStreamClient | null = null;
  private stopped = true;
  private loopPromise: Promise<void> | null = null;

  constructor(private readonly options: GoalPlannerQueueOptions) {
    this.stream = options.stream ?? GOAL_PLANNER_STREAM;
    this.group = options.consumerGroup ?? GOAL_PLANNER_CONSUMER_GROUP;
    this.consumer = options.consumerName ?? `hub-planner-${process.pid}-${randomUUID().slice(0, 8)}`;
  }

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    const factory =
      this.options.clientFactory ??
      (async () => {
        const { redisClient } = await import('../services/redis.js');
        const dup = redisClient.duplicate();
        dup.on('error', (err) => logger.error({ err }, 'Goal planner Redis client error'));
        await dup.connect();
        return dup as unknown as GoalPlannerStreamClient;
      });
    this.client = await factory();
    try {
      await this.client.xGroupCreate(this.stream, this.group, '$', { MKSTREAM: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('BUSYGROUP')) throw err;
    }
    this.loopPromise = this.pollLoop();
    logger.info({ stream: this.stream, group: this.group, consumer: this.consumer }, 'Goal planner queue started');
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    const client = this.client;
    this.client = null;
    if (client) {
      await client.quit().catch((err) => logger.warn({ err }, 'Goal planner Redis quit error'));
    }
    if (this.loopPromise) {
      await this.loopPromise.catch(() => {});
      this.loopPromise = null;
    }
    logger.info('Goal planner queue stopped');
  }

  async processStreamEntry(message: Record<string, string>): Promise<GoalPlannerJob | null> {
    if (!message.data) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(message.data);
    } catch {
      return null;
    }
    const job = parseGoalPlannerJob(parsed);
    if (!job) return null;
    try {
      await this.options.onPlan(job);
    } catch (err) {
      if (this.options.onError) {
        await this.options.onError(job, err).catch((e) => logger.warn({ e, goalId: job.goalId }, 'Goal planner onError failed'));
      }
      throw err;
    }
    return job;
  }

  private async pollLoop(): Promise<void> {
    while (!this.stopped && this.client) {
      try {
        const batches = await this.client.xReadGroup(
          this.group,
          this.consumer,
          [{ key: this.stream, id: '>' }],
          { COUNT: 10, BLOCK: 2000 }
        );
        if (!batches) continue;
        for (const batch of batches) {
          for (const entry of batch.messages) {
            try {
              await this.processStreamEntry(entry.message);
            } catch (err) {
              logger.warn({ err, id: entry.id }, 'Goal planner entry handling failed');
            } finally {
              await this.client?.xAck(this.stream, this.group, entry.id).catch(() => {});
            }
          }
        }
      } catch (err) {
        if (this.stopped) break;
        logger.warn({ err: err instanceof Error ? err.message : err }, 'Goal planner poll error');
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }
}

let activeQueue: GoalPlannerQueue | null = null;

export async function startGoalPlannerQueue(options: GoalPlannerQueueOptions): Promise<GoalPlannerQueue> {
  if (activeQueue) return activeQueue;
  const queue = new GoalPlannerQueue(options);
  await queue.start();
  activeQueue = queue;
  return queue;
}

export async function stopGoalPlannerQueue(): Promise<void> {
  if (!activeQueue) return;
  const queue = activeQueue;
  activeQueue = null;
  await queue.stop();
}
