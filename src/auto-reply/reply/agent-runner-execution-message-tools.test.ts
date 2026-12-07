import { expect, it, vi } from "vitest";
import {
  setupAgentRunnerExecutionTestState,
  getExecuteAgentTurnForTest,
  createFollowupRun,
  createMinimalRunAgentTurnParams,
} from "./agent-runner-execution.test-support.js";

const state = await setupAgentRunnerExecutionTestState();
const executeAgentTurn = await getExecuteAgentTurnForTest();

function messageRun() {
  const followupRun = createFollowupRun();
  followupRun.run.sourceReplyDeliveryMode = "message_tool_only";
  return followupRun;
}

it("clears run ownership when model preflight fails", async () => {
  const onAgentRunTerminalOutcome = vi.fn();
  const { clearAgentRunContext } = await import("../../infra/agent-run-registry.js");
  const failure = new Error("model preflight failed");
  using _ = vi
    .spyOn(
      await import("../../agents/session-model-auto-revert.js"),
      "createAgentPatchedSessionModelRunGuard",
    )
    .mockRejectedValueOnce(failure);

  await expect(
    executeAgentTurn(
      createMinimalRunAgentTurnParams({
        followupRun: messageRun(),
        opts: { runId: "preflight-failure", onAgentRunTerminalOutcome },
      }),
    ),
  ).rejects.toBe(failure);

  expect(clearAgentRunContext).toHaveBeenCalledWith("preflight-failure", expect.any(String));
  expect(onAgentRunTerminalOutcome).toHaveBeenCalledExactlyOnceWith("failed");
  expect(state.recordMessageToolRunOutcomeMock).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      runId: "preflight-failure",
      outcome: "mute",
      runStatus: "errored",
    }),
  );
  expect(state.runWithModelFallbackMock).not.toHaveBeenCalled();
});
