import { expect, it, vi } from "vitest";
import { setupExecutionSuite } from "./agent-runner-execution-suite.test-support.js";
import {
  createRunResult,
  createFollowupRun,
  runFallbackCandidate,
  expectMockCallArgFields,
} from "./agent-runner-execution.test-support.js";
import type { FallbackRunnerParams } from "./agent-runner-execution.test-support.js";

const loadProviderScopedThinkingCatalog = vi.hoisted(() => vi.fn());

// mock-isolation: Supply the thinking catalog fixture without live model discovery.
vi.mock("../../agents/model-catalog.runtime.js", () => ({ loadProviderScopedThinkingCatalog }));

const { state, runTurn } = await setupExecutionSuite();

function selectFallback(provider: string, model: string) {
  state.runWithModelFallbackMock.mockImplementationOnce((params: FallbackRunnerParams) =>
    runFallbackCandidate(params, provider, model),
  );
}

it.each([
  { queued: "group", current: undefined, expected: "group" },
  { queued: "direct", current: "Channel", expected: "channel" },
] as const)(
  "forwards authoritative $expected type over queued $queued metadata",
  async ({ queued, current, expected }) => {
    const sessionKey = "agent:main:opaque:binding";
    state.isCliProviderMock.mockReturnValue(true);
    selectFallback("codex-cli", "gpt-5.4");
    state.runCliAgentMock.mockResolvedValueOnce(createRunResult("final"));
    await runTurn({
      sessionKey,
      followupRun: createFollowupRun({
        agentId: "main",
        provider: "codex-cli",
        model: "gpt-5.4",
        sessionKey,
        chatType: queued,
      }),
      sessionCtx: { Provider: "discord", MessageSid: "msg", ChatType: current },
    });
    expectMockCallArgFields(state.runCliAgentMock, 0, "CLI run params", {
      sessionKey,
      chatType: expected,
    });
  },
);

// Codex CLI runs OpenAI models and cannot carry Daybreak; other CLI models run as Standard.
it.each([
  ["codex-cli", "gpt-5.4", "standard", true],
  ["codex-cli", "gpt-5.4", "daybreak_blue", false],
  ["codex-cli", "gpt-5.4", "daybreak_red", false],
  ["claude-cli", "opus", "daybreak_blue", true],
  ["claude-cli", "opus", "daybreak_red", true],
] as const)(
  "gates Access for a %s/%s chat CLI turn (%s)",
  async (provider, model, cyberAccessProgram, runs) => {
    loadProviderScopedThinkingCatalog.mockResolvedValue([]);
    state.isCliProviderMock.mockReturnValue(true);
    selectFallback(provider, model);
    state.runCliAgentMock.mockResolvedValueOnce(createRunResult("final"));
    const result = await runTurn({
      followupRun: createFollowupRun({ provider, model, cyberAccessProgram }),
    });
    expect(result.kind).toBe(runs ? "success" : "final");
    expect(state.runCliAgentMock).toHaveBeenCalledTimes(runs ? 1 : 0);
  },
);
