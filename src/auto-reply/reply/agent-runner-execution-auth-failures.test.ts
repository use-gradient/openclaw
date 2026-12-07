import { describe, expect, it } from "vitest";
import { OAuthRefreshFailureError } from "../../agents/auth-profiles/oauth-refresh-failure.js";
import {
  setupAgentRunnerExecutionTestState,
  getExecuteAgentTurnForTest,
  createMinimalRunAgentTurnParams,
} from "./agent-runner-execution.test-support.js";

const state = await setupAgentRunnerExecutionTestState();

describe("executeAgentTurn: authentication failures", () => {
  it.each([
    {
      label: "transient OpenAI refresh failures",
      error: new OAuthRefreshFailureError({
        provider: "openai",
        message: "temporary upstream issue",
      }),
    },
  ])("does not offer provider login for $label", async ({ error }) => {
    state.runEmbeddedAgentMock.mockRejectedValueOnce(error);

    const executeAgentTurn = await getExecuteAgentTurnForTest();
    const result = await executeAgentTurn(createMinimalRunAgentTurnParams());

    expect(result.kind).toBe("final");
    if (result.kind === "final") {
      expect(result.payload.presentation).toBeUndefined();
    }
  });
});
