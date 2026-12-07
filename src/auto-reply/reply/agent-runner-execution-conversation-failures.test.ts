import { assert, expect, it } from "vitest";
import {
  setupAgentRunnerExecutionTestState,
  getExecuteAgentTurnForTest,
  createMinimalRunAgentTurnParams,
  GENERIC_RUN_FAILURE_TEXT,
  NON_DIRECT_FAILURE_SURFACE_CASES,
  createNonDirectFailureSessionCtx,
} from "./agent-runner-execution.test-support.js";

const state = await setupAgentRunnerExecutionTestState();
const executeAgentTurn = await getExecuteAgentTurnForTest();

async function internalFailure(error: Error) {
  state.isInternalMessageChannelMock.mockReturnValue(true);
  state.runEmbeddedAgentMock.mockRejectedValueOnce(error);
  return (await getExecuteAgentTurnForTest())({
    ...createMinimalRunAgentTurnParams({
      sessionCtx: { Provider: "chat", Surface: "chat", MessageSid: "msg" },
    }),
    commandBody: "hello",
  });
}

it.each([NON_DIRECT_FAILURE_SURFACE_CASES[0]])(
  "surfaces a safe failure for an accepted request in $label chats",
  async (testCase) => {
    state.runEmbeddedAgentMock.mockRejectedValueOnce(
      new Error("openai/gpt-5.5 ended with an incomplete terminal response"),
    );

    const result = await executeAgentTurn(
      createMinimalRunAgentTurnParams({
        sessionCtx: createNonDirectFailureSessionCtx(testCase),
      }),
    );

    assert(result.kind === "final");
    expect(result.payload).toMatchObject({ text: GENERIC_RUN_FAILURE_TEXT, isError: true });
    expect(result.payload.text).not.toContain("openai/gpt-5.5");
  },
);

it("shows recovery guidance without provider diagnostics on internal control surfaces", async () => {
  const providerError = "provider failed with actionable details";
  const result = await internalFailure(new Error(providerError));

  assert(result.kind === "final");
  expect(result.payload.text).toContain("OpenClaw couldn't finish this reply.");
  expect(result.payload.text).not.toContain(providerError);
  expect(result.payload.text).toContain("openclaw logs --follow");
  expect(result.payload.text).toMatch(/terminal/i);
});
