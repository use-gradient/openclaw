import { beforeEach, expect, it, vi } from "vitest";
import type { EmbeddedRunAttemptParams } from "../run-shared/run/types.js";
import * as fixtures from "./lifecycle.test-support.js";
import type { AgentHarnessIsolatedCompletionParamsV2 } from "./types.js";

const runEmbeddedAttempt = vi.hoisted(() => vi.fn());
const completeWithPreparedSimpleCompletionModel = vi.hoisted(() => vi.fn());

vi.mock("../run-shared/run/attempt.js", () => ({ runEmbeddedAttempt }));
vi.mock("../simple-completion-execution.js", () => ({ completeWithPreparedSimpleCompletionModel }));

import { createOpenClawAgentHarness, isBuiltInOpenClawAgentHarness } from "./builtin-openclaw.js";

const deadline = { kind: "bounded" as const, deadlineAtMs: 123_456 };
const lifecycle = (phase: string) => ({ stream: "lifecycle", data: { phase } });

let harness: ReturnType<typeof createOpenClawAgentHarness>;
beforeEach(() => {
  harness = createOpenClawAgentHarness();
  runEmbeddedAttempt.mockReset().mockImplementation(async (params: EmbeddedRunAttemptParams) => {
    params.onAttemptDeadlineChanged?.(deadline);
    params.onAttemptTimeoutArmed?.();
    await params.onAgentEvent?.(lifecycle("start"));
    await params.onAgentEvent?.(lifecycle(params.deferTerminalLifecycle ? "finishing" : "end"));
    return {
      ...fixtures.createAttemptResult(),
      currentAttemptCompletedAssistant: fixtures.createFinalAssistant(),
    };
  });
  completeWithPreparedSimpleCompletionModel.mockReset();
});

it("brands only host-created instances as the built-in runtime", () => {
  expect(isBuiltInOpenClawAgentHarness(harness)).toBe(true);
  expect(isBuiltInOpenClawAgentHarness({ ...harness })).toBe(false);
});

it("rejects harness-owned isolated authorization", async () => {
  const params = {
    ...fixtures.createAttemptParams(),
    authorization: {
      owner: "harness",
      plan: { providerForAuth: "openai", authProfileProviderForAuth: "openai" },
      authProfileStore: { version: 1, profiles: {} },
    },
    config: {},
    systemPrompt: "system",
    agentId: "main",
    agentDir: "/tmp/agent",
  } satisfies AgentHarnessIsolatedCompletionParamsV2;

  await expect(harness.runIsolatedCompletionV2?.(params)).rejects.toThrow(
    "requires host-prepared authorization",
  );
  expect(completeWithPreparedSimpleCompletionModel).not.toHaveBeenCalled();
});
