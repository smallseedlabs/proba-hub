import { describe, expect, it, vi } from 'vitest';
import {
  GOAL_PLANNER_CONSUMER_GROUP,
  GOAL_PLANNER_STREAM,
  GoalPlannerQueue,
  enqueueGoalPlan,
  type GoalPlannerJob,
  type GoalPlannerStreamClient,
} from './goal-planner-queue.js';

const JOB: GoalPlannerJob = {
  workspaceId: 'seedbed',
  userId: '11111111-1111-4111-8111-111111111111',
  goalId: '22222222-2222-4222-8222-222222222222',
  threadId: '33333333-3333-4333-8333-333333333333',
  reason: 'brain_timeout_deferred',
};

describe('goal-planner-queue', () => {
  it('enqueues valid goal-planner jobs to proba.goal.planner and rejects incomplete jobs', async () => {
    const xAdd = vi.fn().mockResolvedValue('1700000000000-0');
    const id = await enqueueGoalPlan(JOB, { client: { xAdd } });
    expect(id).toBe('1700000000000-0');
    expect(xAdd).toHaveBeenCalledWith(GOAL_PLANNER_STREAM, '*', {
      data: JSON.stringify(JOB),
    });

    await expect(
      enqueueGoalPlan({ ...JOB, goalId: '   ' }, { client: { xAdd } })
    ).rejects.toThrow(/Invalid GoalPlannerJob/);
  });

  it('processes valid stream entries, ignores malformed ones, and invokes onError on failure', async () => {
    const onPlan = vi.fn().mockResolvedValue(undefined);
    const onError = vi.fn().mockResolvedValue(undefined);
    const queue = new GoalPlannerQueue({ onPlan, onError });

    expect(await queue.processStreamEntry({})).toBeNull();
    expect(await queue.processStreamEntry({ data: '{bad-json' })).toBeNull();
    expect(await queue.processStreamEntry({ data: JSON.stringify({ workspaceId: 'seedbed' }) })).toBeNull();
    expect(onPlan).not.toHaveBeenCalled();

    const processed = await queue.processStreamEntry({ data: JSON.stringify(JOB) });
    expect(processed).toEqual(JOB);
    expect(onPlan).toHaveBeenCalledWith(JOB);
    expect(onError).not.toHaveBeenCalled();

    const boom = new Error('brain_unavailable');
    onPlan.mockRejectedValueOnce(boom);
    await expect(queue.processStreamEntry({ data: JSON.stringify(JOB) })).rejects.toThrow('brain_unavailable');
    expect(onError).toHaveBeenCalledWith(JOB, boom);
  });

  it('consumes entries from Redis Stream, acks them, and stops cleanly', async () => {
    let delivered = false;
    const xGroupCreate = vi.fn().mockResolvedValue('OK');
    const xAck = vi.fn().mockResolvedValue(1);
    const quit = vi.fn().mockResolvedValue('OK');
    const xReadGroup = vi.fn(async () => {
      if (delivered) {
        await new Promise((r) => setTimeout(r, 20));
        return null;
      }
      delivered = true;
      return [
        {
          name: GOAL_PLANNER_STREAM,
          messages: [
            { id: '1-0', message: { data: JSON.stringify(JOB) } },
            { id: '2-0', message: { data: JSON.stringify({ ...JOB, reason: 'deep_research_deferred' }) } },
          ],
        },
      ];
    });

    const client: GoalPlannerStreamClient = { xGroupCreate, xReadGroup, xAck, quit };
    const onPlan = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('timeout'));
    const onError = vi.fn().mockResolvedValue(undefined);

    const queue = new GoalPlannerQueue({
      onPlan,
      onError,
      clientFactory: async () => client,
    });

    await queue.start();
    await new Promise((r) => setTimeout(r, 60));
    await queue.stop();

    expect(xGroupCreate).toHaveBeenCalledWith(GOAL_PLANNER_STREAM, GOAL_PLANNER_CONSUMER_GROUP, '$', {
      MKSTREAM: true,
    });
    expect(onPlan).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(xAck).toHaveBeenCalledWith(GOAL_PLANNER_STREAM, GOAL_PLANNER_CONSUMER_GROUP, '1-0');
    expect(xAck).toHaveBeenCalledWith(GOAL_PLANNER_STREAM, GOAL_PLANNER_CONSUMER_GROUP, '2-0');
    expect(quit).toHaveBeenCalledTimes(1);
  });
});
