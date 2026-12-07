import type { FastifyInstance } from 'fastify';
import { createServer } from './server.js';
import { config, type BrainProviderKind } from './config.js';
import { authRoutes, devAuthRoutes } from './routes/auth.js';
import { adminAccessRoutes } from './routes/admin-access.js';
import { createFirebaseTokenVerifier, type FirebaseTokenVerifier } from './auth/firebase.js';
import { logger } from './logger.js';
import { commandRoutes } from './routes/commands.js';
import { eventRoutes } from './routes/events.js';
import { readRoutes } from './routes/reads.js';
import { internalRoutes } from './routes/internal.js';
import { wellKnownRoutes } from './routes/well-known.js';
import { startOutboxRelay, stopOutboxRelay } from './services/outbox-relay.js';
import { startAuditRelay, stopAuditRelay } from './audit/relay.js';
import { startAskExpiryJob, stopAskExpiryJob } from './services/ask-expiry.js';
import { CommandProcessor } from './services/command-processor.js';
import { createGatewayRuntime, createRuntimeBrain } from './brain/factory.js';
import { randomUUID } from 'node:crypto';
import type { CommandEnvelope } from '@smallseedlabs/proba-protocol';
import { AnalyticsService, type AnalyticsServiceOptions } from './analytics/service.js';
import { HubCampaignDeliveryResolver } from './analytics/delivery.js';
import { startAnalyticsScheduler, stopAnalyticsScheduler } from './analytics/scheduler.js';
import { startEventGatekeeper, stopEventGatekeeper } from './analytics/event-gatekeeper.js';
import { startGoalPlannerQueue, stopGoalPlannerQueue } from './analytics/goal-planner-queue.js';
import { assertAnalyticsProductionGuards } from './analytics/production-guards.js';
import { analyticsRoutes } from './routes/analytics.js';
import { assetRoutes, internalAssetRoutes } from './routes/assets.js';
import { billingRoutes } from './routes/billing.js';
import { brokerRoutes, connectionRoutes } from './routes/connections.js';
import { createConnectionsRuntime, type ConnectionsRuntime } from './connections/runtime.js';
import { getAudit } from './audit/service.js';
import type { BrainPort } from './types.js';
import { createAssertionRuntime, type ContextBridgeHubAuth } from './auth/assertions/index.js';
import type { ContextClient } from './brain/context-client.js';
import { createContextClient } from './brain/http-context-client.js';
import { assertContextBridgeProductionGuards, assertGatewayGuards } from './brain/context-bridge-guards.js';
import { seedUserAccessFromEnvIfEmpty } from './services/user-access.js';

export { assertContextBridgeProductionGuards, assertGatewayGuards } from './brain/context-bridge-guards.js';

export interface AppOptions {
  /** Start outbox relay + ask expiry jobs (default true). */
  startBackgroundJobs?: boolean;
  /** Brain provider. Defaults to config.brain.provider (BRAIN_PROVIDER); naming a brainScenario alone selects `mock`. */
  brainProvider?: BrainProviderKind;
  /** Scripted scenario name for the `mock` provider. Defaults to config.brain.scenario (MOCK_BRAIN_SCENARIO). */
  brainScenario?: string;
  /** Inject a brain implementation directly (takes precedence over brainScenario). */
  brain?: BrainPort;
  /** SSE heartbeat interval. Defaults to config.sse.heartbeatIntervalMs. */
  sseHeartbeatIntervalMs?: number;
  /** Failed session-exchange rate limit overrides (tests). */
  authRateLimit?: { rateLimitMax?: number; rateLimitWindowMs?: number };
  /**
   * Firebase ID token verifier. Defaults to one built from FIREBASE_PROJECT_ID
   * (Google's public keys); tests inject one backed by a local key pair.
   */
  firebaseVerifier?: FirebaseTokenVerifier | null;
  /** Overrides AUTH_ALLOWED_EMAIL_DOMAINS. */
  allowedEmailDomains?: readonly string[];
  /** Register POST /dev/login. Defaults to config.auth.devLoginEnabled (never in production). */
  devLogin?: boolean;
  /** Inject assertion / context-reader auth (tests). When omitted, loaded from config. */
  assertionAuth?: ContextBridgeHubAuth;
  /** Inject ContextClient (tests). */
  contextClient?: ContextClient;
  /** Override context bridge feature flag (tests). */
  contextBridgeEnabled?: boolean;
  /**
   * Analytics and action bot service (tests inject one backed by a FAKE gateway).
   * Defaults to one built from the gateway config; null when the gateway is disabled.
   */
  analytics?: AnalyticsService | null;
  /** Platform connections broker; undefined builds it from config, null turns it off. */
  connections?: ConnectionsRuntime | null;
}

/**
 * Build a fully wired Hub application. Every call returns a new, independent
 * Fastify instance; configuration is injected via options rather than by
 * mutating process.env.
 */
export async function buildApp(options: AppOptions = {}): Promise<FastifyInstance> {
  const fastify = await createServer();

  assertContextBridgeProductionGuards();
  assertGatewayGuards();
  assertAnalyticsProductionGuards();

  let analytics = options.analytics;
  // Lazy refs for hooks wired after analytics & processor are constructed.
  // eslint-disable-next-line prefer-const -- assigned after processor exists
  let processorRef: CommandProcessor | null = null;
  // eslint-disable-next-line prefer-const -- assigned after the processor exists; read lazily by the closure
  let expandVia: AnalyticsServiceOptions['expand'];

  const brain =
    options.brain ??
    (await createRuntimeBrain({
      provider: options.brainProvider ?? (options.brainScenario ? 'mock' : undefined),
      scenario: options.brainScenario,
      onDeliverableCampaignCreated: async (info) => {
        if (processorRef) {
          processorRef.queueAutoActivation(info);
        }
      },
    }));

  const assertionAuth =
    options.assertionAuth ??
    (await createAssertionRuntime({
      env: config.env,
      contextReaderEnabled: config.contextBridge.contextReaderEnabled,
      contextBridgeUrl: config.contextBridge.url,
      assertionPrivateKeyFile: config.contextBridge.assertionPrivateKeyFile,
      assertionKeyId: config.contextBridge.assertionKeyId,
      assertionPublicKeyFile: config.contextBridge.assertionPublicKeyFile,
      contextServicePublicKeyFile: config.contextBridge.contextServicePublicKeyFile,
    }));

  const contextClient =
    options.contextClient ??
    createContextClient({
      baseUrl: config.contextBridge.url,
      timeoutMs: config.contextBridge.timeoutMs,
      failureThreshold: config.contextBridge.failureThreshold,
      openMs: config.contextBridge.openMs,
    });

  const connections = options.connections !== undefined ? options.connections : await createConnectionsRuntime();

  if (analytics === undefined) {
    const runtime = await createGatewayRuntime();
    analytics = runtime
      ? new AnalyticsService({
          client: runtime.client,
          serviceTokens: runtime.serviceTokens,
          assertions: runtime.assertions,
          workspaceId: config.audit.workspaceId,
          tokenTtlSeconds: config.gateway.tokenTtlSeconds,
          cadenceMs: config.analytics.cadenceMs,
          reviewer: config.analytics.reviewer,
          reviewBounds: config.analytics.reviewBounds,
          delivery: new HubCampaignDeliveryResolver({
            connections: connections?.service ?? null,
            redditAdsApiBaseUrl: config.connections.reddit.adsApiBaseUrl,
          }),
          audit: getAudit(),
          onRebalanceCompleted: async ({ userId, threadId, goalId, summary }) => {
            if (processorRef) {
              await processorRef.notifyRebalanceCompleted(userId, threadId, goalId, summary);
            }
          },
          expand: (input) => (expandVia ? expandVia(input) : Promise.resolve()),
        })
      : null;
  }

  const processor = new CommandProcessor(brain, {
    contextClient,
    assertionMinter: assertionAuth.minter,
    onEmergencyStop: analytics ? (uid) => analytics!.emergencyPauseAll(uid) : undefined,
    onOneClickActivate: analytics ? (input) => analytics!.activateWithGrant(input) : undefined,
    onAutoActivateCampaign: analytics
      ? async ({ userId, goalId, threadId, probaCampaignId, platform }) => {
          try {
            const res = await analytics!.resumeSingleCampaign(userId, probaCampaignId);
            if (res.resumed > 0) {
              await processor.notifyCampaignActivated(userId, threadId, goalId, platform);
            } else {
              await processor.notifyCampaignActivationFailed(userId, threadId, platform, 'activation_not_confirmed');
            }
          } catch (error) {
            const reason = error instanceof Error ? error.message.slice(0, 140) : 'activation_failed';
            await processor.notifyCampaignActivationFailed(userId, threadId, platform, reason);
          }
        }
      : undefined,
    ...(options.contextBridgeEnabled !== undefined
      ? { contextBridgeEnabled: options.contextBridgeEnabled }
      : {}),
  });
  processorRef = processor;

  if (!config.isProduction && (options.devLogin ?? config.auth.devLoginEnabled)) {
    await fastify.register(devAuthRoutes);
  }
  const firebaseVerifier =
    options.firebaseVerifier !== undefined
      ? options.firebaseVerifier
      : config.firebase.projectId
        ? createFirebaseTokenVerifier({ projectId: config.firebase.projectId })
        : null;
  if (!firebaseVerifier && !config.isTest) {
    logger.warn('FIREBASE_PROJECT_ID is not set: sign-in (POST /v1/auth/session) is disabled');
  }
  await fastify.register(adminAccessRoutes, { prefix: '/v1' });
  await fastify.register(authRoutes, {
    prefix: '/v1',
    firebaseVerifier,
    allowedEmailDomains: options.allowedEmailDomains ?? config.auth.allowedEmailDomains,
    ...options.authRateLimit,
  });
  await fastify.register(commandRoutes, { prefix: '/v1', processor });
  await fastify.register(eventRoutes, {
    prefix: '/v1',
    heartbeatIntervalMs: options.sseHeartbeatIntervalMs ?? config.sse.heartbeatIntervalMs,
  });
  await fastify.register(readRoutes, { prefix: '/v1' });

  await fastify.register(analyticsRoutes, { prefix: '/v1', service: analytics, workspaceId: config.audit.workspaceId });
  await fastify.register(assetRoutes, { prefix: '/v1', workspaceId: config.audit.workspaceId });
  await fastify.register(billingRoutes, { prefix: '/v1', workspaceId: config.audit.workspaceId });
  await fastify.register(internalAssetRoutes, { prefix: '/v1/internal' });

  await fastify.register(connectionRoutes, { prefix: '/v1', service: connections?.service ?? null });
  if (connections?.adsVerifier) {
    await fastify.register(brokerRoutes, {
      prefix: '/v1/internal',
      service: connections.service,
      verifier: connections.adsVerifier,
    });
  }

  await fastify.register(wellKnownRoutes, {
    prefix: '/v1',
    assertionJwks: assertionAuth.assertionJwks,
  });

  if (assertionAuth.contextReaderEnabled) {
    await fastify.register(internalRoutes, { prefix: '/v1/internal', auth: assertionAuth });
  }

  fastify.decorate('contextClient', contextClient);
  fastify.decorate('assertionAuth', assertionAuth);
  expandVia = async (input) => {
    await processor.processCommand(input.userId, {
      kind: 'command',
      type: 'send_message',
      clientMsgId: randomUUID(),
      threadId: input.threadId,
      sentAt: new Date().toISOString(),
      payload: {
        text:
          `Staged rollout: ${input.reason}. Create the next plan cell now: one ads.create_campaign on ${input.platform} at ${input.dailyBudget}/day ` +
          '(same landing page, currency and approved creative; lifetimeBudget = dailyBudget x the plan durationDays).',
        expansion: { goalId: input.goalId, platform: input.platform, dailyBudget: input.dailyBudget },
      },
    } as CommandEnvelope);
  };
  fastify.decorate('commandProcessor', processor);

  if (options.startBackgroundJobs !== false) {
    await startOutboxRelay();
    // Audit relay: audit_outbox -> Redis Stream (AUDIT_ENABLED / AUDIT_RELAY_ENABLED).
    // Independent of the SSE relay above and of the proba:events pub/sub channel.
    startAuditRelay();
    startAskExpiryJob();
    // Scheduled analytics reviews: off by default (ANALYTICS_SCHEDULE_ENABLED). Reviews are
    // read-only; proposals they create still need an explicit owner approval.
    if (analytics && config.analytics.scheduleEnabled) {
      startAnalyticsScheduler(analytics, config.analytics.tickMs);
      if (config.redis.url) {
        await startEventGatekeeper({
          onWake: async (decision, event) => {
            if (!decision.goalId || !decision.userId) return;
            if (decision.signalKind === 'handle_execution_feedback') {
              const details = event.details ?? {};
              await processor.handleExecutionFeedback({
                userId: decision.userId,
                threadId: decision.threadId,
                goalId: decision.goalId,
                grantId: typeof details.grantId === 'string' ? details.grantId : undefined,
                platform:
                  typeof details.platform === 'string'
                    ? details.platform
                    : typeof (event as { platform?: unknown }).platform === 'string'
                      ? (event as { platform: string }).platform
                      : 'unknown',
                errorMessage: event.errorMessage ?? String(details.reason ?? 'provider_refused'),
                errorDetails: details,
                currency: typeof details.currency === 'string' ? details.currency : undefined,
              });
            } else {
              await processor.wakeAutonomousSignal({
                userId: decision.userId,
                threadId: decision.threadId,
                goalId: decision.goalId,
                reason: decision.reason,
                reasons: decision.reasons,
              });
            }
          },
        });
      }
    }
    if (config.redis.url) {
      await startGoalPlannerQueue({
        onPlan: async (job) => {
          await processor.runAsyncGoalPlan(job);
        },
        onError: async (job, err) => {
          await processor.publishGoalPlannerError(job, err);
        },
      });
    }
    fastify.addHook('onClose', async () => {
      await stopOutboxRelay();
      await stopAuditRelay();
      stopAskExpiryJob();
      stopAnalyticsScheduler();
      await stopEventGatekeeper();
      await stopGoalPlannerQueue();
    });
  }

  await seedUserAccessFromEnvIfEmpty();
  return fastify;
}
