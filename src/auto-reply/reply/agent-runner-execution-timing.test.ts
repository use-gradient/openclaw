import { expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import {
  createMinimalRunAgentTurnParams,
  getRawExecuteAgentTurnForTest,
  setupAgentRunnerExecutionTestState,
} from "./agent-runner-execution.test-support.js";

const state = await setupAgentRunnerExecutionTestState();
const executeAgentTurn = await getRawExecuteAgentTurnForTest();

it("settles the turn's attribution before model-routing hooks run", async () => {
  const capture = createDeferred();
  const entered = createDeferred();
  const hook = vi.fn(async () => undefined);
  const registry = createEmptyPluginRegistry();
  registry.typedHooks.push({
    pluginId: "model-routing-fixture",
    hookName: "before_model_resolve",
    source: "test",
    handler: hook,
  });
  initializeGlobalHookRunner(registry);
  const turn = createMinimalRunAgentTurnParams();
  turn.opts = {
    awaitSessionDiffBaseline: () => {
      entered.resolve();
      return capture.promise;
    },
  };
  state.runEmbeddedAgentMock.mockResolvedValue({ payloads: [{ text: "answer" }], meta: {} });
  const pending = executeAgentTurn(turn);
  try {
    await awaitGateBeforeSettlement(entered.promise, pending, "Model routing skipped attribution");
    expect(hook).not.toHaveBeenCalled();
    capture.resolve();
    await pending;
    expect(hook).toHaveBeenCalledOnce();
  } finally {
    capture.resolve();
    await pending.catch(() => undefined);
    resetGlobalHookRunner();
  }
});
