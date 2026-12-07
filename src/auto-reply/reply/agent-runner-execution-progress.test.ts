import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getDiagnosticSessionActivitySnapshot,
  markDiagnosticEmbeddedRunStarted,
  resetDiagnosticRunActivityForTest,
} from "../../logging/diagnostic-run-activity.js";
import { markDiagnosticModelStartedForTest } from "../../logging/diagnostic-run-activity.test-support.js";
import {
  setupAgentRunnerExecutionTestState,
  getExecuteAgentTurnForTest,
  createMinimalRunAgentTurnParams,
} from "./agent-runner-execution.test-support.js";
import type { EmbeddedAgentParams } from "./agent-runner-execution.test-support.js";
import type { AgentTurnParams } from "./agent-runner-execution.types.js";

const sanitizerState = vi.hoisted(() => ({
  sanitizeUserFacingText: vi.fn(),
}));

vi.mock("../../agents/embedded-agent-helpers/sanitize-user-facing-text.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../agents/embedded-agent-helpers/sanitize-user-facing-text.js")
  >("../../agents/embedded-agent-helpers/sanitize-user-facing-text.js");
  sanitizerState.sanitizeUserFacingText.mockImplementation(actual.sanitizeUserFacingText);
  return {
    ...actual,
    sanitizeUserFacingText: (...args: Parameters<typeof actual.sanitizeUserFacingText>) =>
      sanitizerState.sanitizeUserFacingText(...args),
  };
});

const state = await setupAgentRunnerExecutionTestState();
const executeAgentTurn = await getExecuteAgentTurnForTest();
const finalResult = () => ({ payloads: [{ text: "final" }], meta: {} });

beforeEach(() => {
  sanitizerState.sanitizeUserFacingText.mockClear();
  resetDiagnosticRunActivityForTest();
});

async function executeTestTurn(
  params?: Parameters<typeof createMinimalRunAgentTurnParams>[0],
  overrides?: Partial<AgentTurnParams>,
) {
  return executeAgentTurn({ ...createMinimalRunAgentTurnParams(params), ...overrides });
}

describe("executeAgentTurn: lifecycle progress", () => {
  it("keeps operational agent events from resetting repeated request evidence", async () => {
    state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      const sessionId = params.sessionId ?? "session";
      const sessionKey = params.sessionKey ?? "main";
      markDiagnosticEmbeddedRunStarted({ sessionId, sessionKey, runId: params.runId });
      for (let attempt = 0; attempt < 2; attempt += 1) {
        markDiagnosticModelStartedForTest({
          sessionId,
          sessionKey,
          runId: params.runId,
          provider: "mock",
          model: "request-model",
          observationUnit: "request",
        });
      }
      expect(
        getDiagnosticSessionActivitySnapshot({ sessionId, sessionKey })
          .repeatedRequestNoProgressAgeMs,
      ).toBe(0);

      for (const event of [
        {
          stream: "item",
          data: { kind: "preamble", phase: "update", progressText: "Working" },
        },
        { stream: "tool", data: { phase: "start", name: "read", toolCallId: "call-1" } },
        {
          stream: "tool",
          data: { phase: "result", name: "read", toolCallId: "call-1", isError: false },
        },
        { stream: "item", data: { phase: "end", status: "completed", itemId: "item-1" } },
        { stream: "thinking", data: { delta: "internal" } },
        { stream: "custom.runtime", data: { status: "ready" } },
      ]) {
        await params.onAgentEvent?.(event);
      }
      expect(
        getDiagnosticSessionActivitySnapshot({ sessionId, sessionKey })
          .repeatedRequestNoProgressAgeMs,
      ).toBeGreaterThanOrEqual(0);
      return finalResult();
    });

    await executeTestTurn();
  });
});
