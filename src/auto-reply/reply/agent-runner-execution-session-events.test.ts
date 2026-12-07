import { describe, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import type { RunCliAgentParams } from "../../agents/cli-runner/types.js";
import * as cronInference from "../../cron/run-inference.js";
import { TEST_SCHEDULED_OCCURRENCE } from "../../cron/scheduled-occurrence.test-support.js";
import { useBundledProviderPolicyArtifactsForTest } from "../../plugin-sdk/test-helpers/provider-policy-artifacts.test-support.js";
import {
  createFollowupRun,
  createMinimalRunAgentTurnParams,
  getRawExecuteAgentTurnForTest,
  runInitialFallbackAttempt,
  type FallbackRunnerParams,
  setupAgentRunnerExecutionTestState,
} from "./agent-runner-execution.test-support.js";
import type {
  ScheduledSessionAutomation,
  SessionEventExecution,
} from "./session-event-contract.js";

useBundledProviderPolicyArtifactsForTest(["anthropic"]);
const state = await setupAgentRunnerExecutionTestState();
const executeAgentTurn = await getRawExecuteAgentTurnForTest();

function createScheduledAutomation(): ScheduledSessionAutomation {
  return {
    occurrence: TEST_SCHEDULED_OCCURRENCE,
    admissionSource: "operator-schedule",
    job: {
      id: "scheduled-target-test",
      name: "Scheduled target test",
      enabled: true,
      createdAtMs: 1,
      updatedAtMs: 1,
      schedule: { kind: "every", everyMs: 60_000 },
      sessionTarget: "session:main",
      wakeMode: "now",
      payload: { kind: "agentTurn", message: "Check for updates" },
      state: {},
    },
    assertCurrent: vi.fn(),
  };
}

function createEventExecution(): SessionEventExecution {
  return { onStarted: vi.fn(), onTerminal: vi.fn() };
}

function useCliFallback(followupRun: ReturnType<typeof createFollowupRun>) {
  followupRun.run.provider = "claude-cli";
  followupRun.run.model = "claude-opus-4-6";
  state.isCliProviderMock.mockReturnValue(true);
  state.runWithModelFallbackMock.mockImplementationOnce(async (params: FallbackRunnerParams) => ({
    result: await runInitialFallbackAttempt(params, "claude-cli", "claude-opus-4-6"),
    provider: "claude-cli",
    model: "claude-opus-4-6",
    attempts: [],
  }));
}

describe("ordinary session event execution", () => {
  const declared = ["openai/gpt-5.4"];

  it("lets a cross-provider CLI fallback select its own account, not the recorded one", async () => {
    const automation = createScheduledAutomation();
    automation.job.inferenceBinding = {
      version: 1,
      provider: "openai",
      profileId: "openai:primary",
      authorizationId: "a".repeat(64),
      authRequirement: "api-key",
      source: "user",
    };
    // Admission selects the recorded account for the run; the CLI fallback is on another provider.
    const followupRun = createFollowupRun({
      scheduledAutomation: automation,
      authProfileId: "openai:primary",
      authProfileIdSource: "user",
    });
    useCliFallback(followupRun);
    using acquire = vi.spyOn(cronInference, "prepareCronRunInference");
    acquire.mockResolvedValue({
      runParams: () => ({
        scheduledLiveProviderAuth: true,
        authProfileId: undefined,
        authProfileIdSource: undefined,
      }),
      runtimeSessionEntry: (entry) => entry,
      assertCandidate: vi.fn(),
      assertCurrent: vi.fn(),
      resolveCliAuthProfile: async (provider, _recorded, live) => {
        expect(provider).toBe("claude-cli");
        return await live();
      },
      dispose: vi.fn(),
    });
    state.runCliAgentMock.mockImplementationOnce(async (params: RunCliAgentParams) => {
      // The recorded openai account never reaches the Claude CLI selection.
      expect(params.authProfileId).not.toBe("openai:primary");
      return { payloads: [{ text: "done" }], meta: {} };
    });

    const result = await executeAgentTurn(createMinimalRunAgentTurnParams({ followupRun }));

    expect(result.outcome, JSON.stringify(result.outcome)).toMatchObject({
      kind: "settled",
      status: "ok",
    });
    expect(state.runCliAgentMock).toHaveBeenCalledOnce();
  });

  it("waits for source preparation and rejects revoked authority before runtime I/O", async ({
    signal,
  }) => {
    const entered = createDeferred();
    const release = createDeferred();
    let current = true;
    const event = createEventExecution();
    event.assertCurrent = () => {
      if (!current) {
        throw new Error("event source retired");
      }
    };
    event.beforeStart = async () => {
      entered.resolve();
      await release.promise;
    };
    const followupRun = createFollowupRun();
    followupRun.run.internalEventExecution = event;
    const pending = executeAgentTurn(createMinimalRunAgentTurnParams({ followupRun }));
    const rejected = expect(pending).rejects.toThrow("event source retired");
    try {
      await withinTest(entered.promise, signal);
      current = false;
      expect(state.resolveCurrentTurnImagesMock).not.toHaveBeenCalled();
      expect(state.runEmbeddedAgentMock).not.toHaveBeenCalled();
      expect(event.onTerminal).not.toHaveBeenCalled();
    } finally {
      release.resolve();
    }
    await rejected;
    expect(state.runEmbeddedAgentMock).not.toHaveBeenCalled();
    expect(event.onStarted).not.toHaveBeenCalled();
    expect(event.onTerminal).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      "failed",
      undefined,
    );
  });
});
