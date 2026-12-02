import type { FastifyInstance } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import {
  commandEnvelopeSchema,
  validateCommandPayload,
  type CommandEnvelope,
} from '@smallseedlabs/proba-protocol';
import type { CommandProcessor } from '../services/command-processor.js';
import { logger } from '../logger.js';
import { pool, transaction } from '../db/client.js';
import type { CommandResult } from '../types.js';
import { parseOneClickPlanBinding, type OneClickPlanBinding } from '../services/one-click.js';
import { getAudit } from '../audit/service.js';
import { TRACE_HEADER, bindTraceId, currentTrace } from '../audit/trace.js';
import type { PoolClient } from 'pg';
import {
  isSpendAsk,
  mintApprovalToken,
  verifyAndConsumeApprovalToken,
  type SpendAskRow,
} from '../auth/approval-token.js';
import { config } from '../config.js';
import { enqueueGoalPlan } from '../analytics/goal-planner-queue.js';
import { managedMayNotUseControlled, roleForEmail } from '../services/user-access.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CommandRoutesOptions {
  processor: CommandProcessor;
}

export async function commandRoutes(fastify: FastifyInstance, opts: CommandRoutesOptions) {
  await fastify.register(rateLimit, {
    max: 120,
    timeWindow: '1 minute',
  });
  const { processor } = opts;

  fastify.post<{ Body: unknown; Reply: CommandResult }>(
    '/commands',
    {
      onRequest: [fastify.authenticate],
    },
    async (request, reply) => {
      const body = request.body;
      const userId = request.user!.id;
      const audit = getAudit();

      // Root the trace in the client's message id (a UUID in the protocol) before
      // anything else is logged or audited; the same id then ties together the
      // command, the brain call, its events and the SSE delivery.
      const rawClientMsgId = (body as { clientMsgId?: unknown } | null)?.clientMsgId;
      bindTraceId(rawClientMsgId);
      const traceId = currentTrace()?.traceId;
      if (traceId) reply.header(TRACE_HEADER, traceId);

      const commandType = (body as { type?: unknown } | null)?.type;
      const baseDetails = {
        commandType: typeof commandType === 'string' ? commandType.slice(0, 64) : null,
      };

      /** command.received (the request's root event) + the outcome events, in one transaction. */
      const reject = async (
        reason: 'validation_error' | 'thread_not_found',
        details: Record<string, unknown>,
        threadId?: string
      ) => {
        await transaction(async (client) => {
          const received = await audit.emit(
            { action: 'command.received', outcome: 'success', root: true, userId, details: baseDetails },
            { tx: client }
          );
          const parentSpanId = received?.spanId;
          if (reason === 'thread_not_found') {
            // The thread exists for someone else or not at all: an ownership check failed.
            await audit.emit(
              {
                action: 'thread.access_denied',
                outcome: 'denied',
                userId,
                target: { type: 'thread', id: threadId ?? 'unknown' },
                errorCode: reason,
                parentSpanId,
                details: { policy: 'thread_ownership' },
              },
              { tx: client }
            );
          }
          await audit.emit(
            {
              action: 'command.rejected',
              outcome: reason === 'thread_not_found' ? 'denied' : 'failure',
              userId,
              errorCode: reason,
              parentSpanId,
              details: { ...baseDetails, reason, ...details },
            },
            { tx: client }
          );
        });
        return reply.code(202).send({
          status: 'rejected',
          clientMsgId: typeof rawClientMsgId === 'string' && rawClientMsgId ? rawClientMsgId : 'unknown',
          reason,
        });
      };

      const validation = commandEnvelopeSchema.safeParse(body);
      if (!validation.success) {
        logger.warn({ error: validation.error }, 'Invalid command envelope');
        // Only paths and codes: zod messages can quote the offending value.
        const issues = validation.error.issues.slice(0, 10).map((i) => ({ path: i.path.join('.'), code: i.code }));
        await reject('validation_error', { stage: 'envelope', issues });
        return reply;
      }

      let envelope = validation.data as CommandEnvelope;

      // The envelope schema types `payload` as unknown; validate it against the
      // per-command-type schema before it reaches the processor/DB.
      if (!validateCommandPayload(envelope.type, envelope.payload)) {
        logger.warn({ type: envelope.type, clientMsgId: envelope.clientMsgId }, 'Invalid command payload');
        await reject('validation_error', { stage: 'payload' }, envelope.threadId);
        return reply;
      }

      if (envelope.threadId) {
        const threadCheck = await pool.query(
          'SELECT id FROM threads WHERE id = $1 AND user_id = $2',
          [envelope.threadId, userId]
        );

        if (threadCheck.rows.length === 0) {
          await reject('thread_not_found', { stage: 'thread' }, envelope.threadId);
          return reply;
        }
      }

      // Read approvalToken from raw body before protocol Zod stripping so it works
      // regardless of whether the installed @smallseedlabs/proba-protocol includes it.
      const rawApprovalToken = (
        body as { payload?: { approvalToken?: unknown } } | null
      )?.payload?.approvalToken;

      const verifySpendAskId =
        envelope.type === 'answer_ask' &&
        ((envelope.payload as { choice?: string }).choice === 'approve' ||
          (envelope.payload as { choice?: string }).choice === 'edit')
          ? (envelope.payload as { askId?: string }).askId
          : envelope.type === 'approve_plan' &&
              (envelope.payload as { approved?: boolean }).approved !== false
            ? (envelope.payload as { planId?: string }).planId
            : undefined;

      // One-click launch: the click's binding (exact amounts the card showed) is only honoured with a
      // consumed spend-approval token for that ask, whatever the ask type.
      const rawOneClick =
        envelope.type === 'answer_ask' && (envelope.payload as { choice?: string }).choice === 'approve'
          ? (body as { payload?: { values?: { oneClick?: unknown } } } | null)?.payload?.values?.oneClick
          : undefined;
      let oneClick: OneClickPlanBinding | undefined;
      if (rawOneClick !== undefined) {
        const parsed = parseOneClickPlanBinding(rawOneClick);
        if (!parsed) {
          return reply.code(400).send({ status: 'rejected', clientMsgId: envelope.clientMsgId, reason: 'invalid_one_click' });
        }
        oneClick = parsed;
      }

      if (typeof verifySpendAskId === 'string') {
        const askResult = await pool.query<SpendAskRow>(
          `SELECT a.id, a.ask_type, a.risk, a.cost_effect
           FROM asks a
           JOIN threads t ON t.id = a.thread_id
           WHERE a.id = $1 AND t.user_id = $2`,
          [verifySpendAskId, userId]
        );
        const askRow = askResult.rows[0];
        if (oneClick && !askRow) {
          return reply.code(404).send({ status: 'rejected', clientMsgId: envelope.clientMsgId, reason: 'ask_not_found' });
        }
        if (askRow && (isSpendAsk(askRow) || oneClick)) {
          const verification = await verifyAndConsumeApprovalToken(pool, {
            token: rawApprovalToken,
            askId: askRow.id,
            userId,
          });
          if (!verification.ok) {
            await transaction(async (client) => {
              const received = await audit.emit(
                {
                  action: 'command.received',
                  outcome: 'success',
                  root: true,
                  userId,
                  threadId: envelope.threadId,
                  details: baseDetails,
                },
                { tx: client }
              );
              const parentSpanId = received?.spanId;
              await audit.emit(
                {
                  action: 'approval.rejected',
                  outcome: 'denied',
                  userId,
                  threadId: envelope.threadId,
                  target: { type: 'ask', id: askRow.id },
                  errorCode: verification.reason,
                  parentSpanId,
                  details: { askType: askRow.ask_type, reason: verification.reason },
                },
                { tx: client }
              );
              await audit.emit(
                {
                  action: 'command.rejected',
                  outcome: 'denied',
                  userId,
                  threadId: envelope.threadId,
                  errorCode: verification.reason,
                  parentSpanId,
                  details: { ...baseDetails, reason: verification.reason },
                },
                { tx: client }
              );
            });
            return reply.code(403).send({
              status: 'rejected',
              clientMsgId: envelope.clientMsgId,
              reason: verification.reason,
            });
          }
        }
      }

      const role = await roleForEmail(request.user!.email);
      if (managedMayNotUseControlled(role, envelope.type, oneClick)) {
        return reply.code(403).send({
          status: 'rejected',
          clientMsgId: envelope.clientMsgId,
          reason: 'mode_not_allowed',
        });
      }

      // Accept: the new thread (if any), command.received and command.accepted
      // commit together. The command itself is processed after the 202.
      envelope = await transaction(async (client: PoolClient) => {
        let accepted = envelope;
        let newThread = false;
        let createdThreadId: string | undefined;
        if (!envelope.threadId) {
          if (envelope.type === 'send_message' || envelope.type === 'create_goal') {
            // A new conversation: give it its own thread so the brain state, goal
            // and messages have somewhere to live (threads.id is NOT NULL for them).
            const title =
              envelope.type === 'create_goal'
                ? (envelope.payload as { title?: string }).title
                : (envelope.payload as { text?: string }).text;
            const created = await client.query<{ id: string }>(
              'INSERT INTO threads (user_id, status, title) VALUES ($1, $2, $3) RETURNING id',
              [userId, 'active', title ? title.slice(0, 500) : null]
            );
            accepted = { ...envelope, threadId: created.rows[0].id };
            newThread = true;
            createdThreadId = created.rows[0].id;
          } else {
            const created = await client.query<{ id: string }>(
              'INSERT INTO threads (user_id, status) VALUES ($1, $2) RETURNING id',
              [userId, 'active']
            );
            createdThreadId = created.rows[0]?.id;
          }
        }
        const received = await audit.emit(
          {
            action: 'command.received',
            outcome: 'success',
            root: true,
            userId,
            threadId: accepted.threadId,
            details: baseDetails,
          },
          { tx: client }
        );
        await audit.emit(
          {
            action: 'command.accepted',
            outcome: 'success',
            userId,
            threadId: accepted.threadId,
            target: accepted.threadId ? { type: 'thread', id: accepted.threadId } : undefined,
            parentSpanId: received?.spanId,
            details: { ...baseDetails, newThread },
          },
          { tx: client }
        );
        if (createdThreadId) {
          await audit.emit(
            {
              action: 'thread.created',
              outcome: 'success',
              userId,
              threadId: newThread ? createdThreadId : undefined,
              target: { type: 'thread', id: createdThreadId },
              parentSpanId: received?.spanId,
              details: { ...baseDetails, boundToCommand: newThread },
            },
            { tx: client }
          );
        }
        if (accepted.type === 'send_message') {
          // The user's message joins the thread. `details` has the length only; the text itself
          // goes in `content` (secrets masked) when AUDIT_CONTENT_ENABLED is on.
          const text = (accepted.payload as { text?: unknown }).text;
          await audit.emit(
            {
              action: 'thread.message_received',
              outcome: 'success',
              userId,
              threadId: accepted.threadId,
              target: accepted.threadId ? { type: 'thread', id: accepted.threadId } : undefined,
              parentSpanId: received?.spanId,
              details: { clientMsgId: accepted.clientMsgId, textLength: typeof text === 'string' ? text.length : 0 },
              ...(typeof text === 'string' ? { content: { kind: 'user_message' as const, text } } : {}),
            },
            { tx: client }
          );
        }
        return accepted;
      });

      // Each command runs in its own transaction, asynchronously after the 202.
      // setImmediate keeps the request's async context, so the processor audits
      // under the same traceId.
      setImmediate(() => {
        processor.processCommand(userId, envelope, oneClick ? { oneClick } : {}).catch((error) => {
          logger.error(
            { error, userId, clientMsgId: envelope.clientMsgId },
            'Command processing failed in background'
          );
          void processor.auditProcessingFailure(userId, envelope, error);
        });
      });

      reply.code(202).send({
        status: 'accepted',
        clientMsgId: envelope.clientMsgId,
      });
    }
  );

  fastify.post<{ Params: { askId: string } }>(
    '/asks/:askId/approval-token',
    {
      onRequest: [fastify.authenticate],
    },
    async (request, reply) => {
      const { askId } = request.params;
      if (!UUID_RE.test(askId)) {
        return reply.code(400).send({ error: 'Invalid askId' });
      }

      const minted = await mintApprovalToken(pool, {
        askId,
        userId: request.user!.id,
      });
      if (!minted) {
        return reply.code(404).send({ error: 'Ask not found' });
      }

      return reply.code(200).send(minted);
    }
  );

  fastify.post<{ Params: { goalId: string }; Body: { consent?: unknown; reason?: unknown } }>(
    '/goals/:goalId/plan-async',
    {
      onRequest: [fastify.authenticate],
    },
    async (request, reply) => {
      const { goalId } = request.params;
      if (!UUID_RE.test(goalId)) {
        return reply.code(400).send({ error: 'Invalid goalId' });
      }
      const body = (request.body ?? {}) as { consent?: unknown; reason?: unknown };
      if (body.consent !== true) {
        return reply.code(400).send({ error: 'Explicit user consent (consent: true) is required for background planning' });
      }
      const userId = request.user!.id;
      const goal = (
        await pool.query<{ id: string; thread_id: string | null }>(
          'SELECT id, thread_id FROM goals WHERE id = $1 AND user_id = $2',
          [goalId, userId]
        )
      ).rows[0];
      if (!goal || !goal.thread_id) {
        return reply.code(404).send({ error: 'Goal or thread not found' });
      }
      const reason =
        typeof body.reason === 'string' && body.reason.trim().length > 0
          ? body.reason.trim().slice(0, 120)
          : 'user_consented_async_plan';
      const streamId = await enqueueGoalPlan({
        workspaceId: config.audit.workspaceId,
        userId,
        goalId,
        threadId: goal.thread_id,
        reason,
      });
      return reply.code(202).send({ queued: true, streamId, goalId, threadId: goal.thread_id });
    }
  );
}
