import path from "node:path";
import { expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { createSessionGoal, getSessionGoal } from "../../config/sessions/goals.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createTestFollowupRun } from "./agent-runner.test-fixtures.js";
import { enqueueGoalContinuation } from "./goal-continuation.js";
import * as queue from "./queue/enqueue.js";

const sessionKey = "agent:main:main";
const sessionId = "goal-session";

async function endGoalTurn(state: { sessionsDir(): string }, placement: Partial<SessionEntry>) {
  setRuntimeConfigSnapshot({});
  const storePath = path.join(state.sessionsDir(), "sessions.json");
  const target = { storePath, agentId: "main", sessionKey };
  await replaceSessionEntry(target, { sessionId, updatedAt: Date.now(), ...placement });
  const goal = await createSessionGoal({ ...target, objective: "Ship the docs" });
  const enqueue = vi.spyOn(queue, "enqueueFollowupRun").mockReturnValue(true);
  const operation = createReplyOperation({ sessionKey, sessionId, resetTriggered: false });
  try {
    const enqueued = await enqueueGoalContinuation({
      base: createTestFollowupRun({
        sessionKey,
        sessionId,
        // The box routes Opus through the Claude CLI, as the Gateway config does there.
        config: {
          agents: {
            defaults: {
              models: { "anthropic/claude-opus-5-5": { agentRuntime: { id: "claude-cli" } } },
            },
          },
        },
        provider: "anthropic",
        model: "claude-opus-5-5",
      }),
      result: { meta: { durationMs: 0, stopReason: "end_turn" }, payloads: [{ text: "Done." }] },
      initialGoalId: goal.id,
      expectedSession: { sessionId },
      sessionKey,
      storePath,
      queueKey: sessionKey,
      settings: { mode: "followup" },
      sourceRunId: "goal-turn",
      operation,
      runFollowup: async () => {},
    });
    const after = await getSessionGoal({ ...target, persist: false });
    return { enqueued, enqueueCalls: enqueue.mock.calls.length, goal: after.goal };
  } finally {
    operation.complete();
    enqueue.mockRestore();
  }
}

it("ends the goal with the turn when the agent cannot call update_goal", () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    // A Claude turn on a paired node gets no OpenClaw tools, so update_goal is unreachable.
    const ended = await endGoalTurn(state, { execHost: "node", execNode: "node-1" });
    expect(ended).toMatchObject({ enqueued: false, enqueueCalls: 0 });
    expect(ended.goal?.status).toBe("complete");
  }));

it("keeps prompting a goal whose agent can still call update_goal", () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const continued = await endGoalTurn(state, {});
    expect(continued).toMatchObject({ enqueued: true, enqueueCalls: 1 });
    expect(continued.goal?.status).toBe("active");
  }));
