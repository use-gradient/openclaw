import { assert, expect, it } from "vitest";
import {
  setupAgentRunnerExecutionTestState,
  makeTestModel,
  getExecuteAgentTurnForTest,
  createFollowupRun,
  initialFallbackAttemptOptions,
  createMinimalRunAgentTurnParams,
} from "./agent-runner-execution.test-support.js";
import type { FallbackRunnerParams } from "./agent-runner-execution.test-support.js";

const state = await setupAgentRunnerExecutionTestState();
const executeAgentTurn = await getExecuteAgentTurnForTest();

it("uses the built-in compaction failure hint when the fallback candidate throws", async () => {
  state.isCompactionFailureErrorMock.mockReturnValue(true);
  state.runWithModelFallbackMock.mockImplementationOnce(async (params: FallbackRunnerParams) => {
    await params.run("custom", "uncataloged-32k", initialFallbackAttemptOptions(params));
    throw new Error("expected fallback candidate to throw");
  });
  state.runEmbeddedAgentMock.mockRejectedValueOnce(
    new Error("Auto-compaction failed: nothing to compact"),
  );

  const followupRun = createFollowupRun();
  followupRun.run.provider = "openrouter";
  followupRun.run.model = "qwen3.6-plus";
  followupRun.run.config = {
    models: {
      providers: {
        openrouter: {
          baseUrl: "https://openrouter.test",
          models: [makeTestModel("qwen3.6-plus", 1_000_000)],
        },
      },
    },
  };

  const result = await executeAgentTurn(createMinimalRunAgentTurnParams({ followupRun }));

  assert(result.kind === "final");
  expect(result.payload.text).toContain("fresh session or using a model");
});
