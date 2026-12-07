import { assert, expect, it, vi } from "vitest";
import { createCliTimeoutError } from "../../agents/cli-runner/no-output-timeout-policy.js";
import { FailoverError } from "../../agents/failover-error.js";
import { MODEL_CHAT_REJECTED_CODE } from "../../agents/failover/error.js";
import { formatBillingErrorMessage } from "../../agents/failover/user-copy.js";
import {
  MISSING_REPLY_NOTICE_TEXT,
  MISSING_REPLY_SIDE_EFFECT_NOTICE_TEXT,
} from "../../agents/reply-completion.js";
import { buildPayloads } from "../../agents/run-shared/run/payloads.test-helpers.js";
import { createAgentRunRestartAbortError } from "../../agents/run-termination.js";
import { makeAssistantMessageFixture } from "../../agents/test-helpers/assistant-message-fixtures.js";
import { ChannelRunAuthorizationError } from "../../channels/message-access/run-authorization-error.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { patchSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { projectChatDisplayMessages } from "../../gateway/chat-display-projection.core.js";
import { reports, seed, target } from "../../gateway/session-lifecycle-run-failure.test-support.js";
import { persistGatewaySessionLifecycleEvent } from "../../gateway/session-lifecycle-state.js";
import { readSessionMessagesAsync } from "../../gateway/session-transcript-readers.js";
import { GatewayDrainingError } from "../../process/command-queue.js";
import {
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../../process/gateway-work-admission.js";
import { createReplyOperation } from "../../sessions/session-controller.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { getReplyPayloadMetadata } from "../reply-payload.js";
import { setupExecutionSuite } from "./agent-runner-execution-suite.test-support.js";
import {
  GENERIC_RUN_FAILURE_TEXT,
  createRunAgentTurnParams,
  createFollowupRun,
  createMinimalRunAgentTurnParams,
  createTestFallbackSummaryError,
} from "./agent-runner-execution.test-support.js";
import { buildKnownAgentRunFailureReplyPayload } from "./agent-runner-failure-reply.js";
import { createReplyDispatcher } from "./reply-dispatcher.js";

const { state, runTurn, runRawTurn, terminalEvents } = await setupExecutionSuite();

function runningOperation(name: string, sessionId = name, upstreamAbortSignal?: AbortSignal) {
  const operation = createReplyOperation({
    sessionKey: `agent:main:${name}`,
    sessionId,
    resetTriggered: false,
    upstreamAbortSignal,
  });
  operation.setPhase("running");
  return operation;
}

function exhausted(cause: Error, error: string) {
  return createTestFallbackSummaryError({
    message: "fallback exhausted",
    soonestCooldownExpiry: null,
    cause,
    attempts: [{ provider: "anthropic", model: "claude", error, reason: "unknown" }],
  });
}

async function finalPayload(params: Parameters<typeof runTurn>[0] = {}) {
  const result = await runTurn(params);
  assert(result.kind === "final");
  return result.payload;
}

it.each([
  { message: MISSING_REPLY_NOTICE_TEXT, expected: MISSING_REPLY_NOTICE_TEXT },
  {
    message: MISSING_REPLY_SIDE_EFFECT_NOTICE_TEXT,
    expected: MISSING_REPLY_SIDE_EFFECT_NOTICE_TEXT,
  },
  { message: "private provider detail", expected: "Agent run failed" },
])(
  "egresses only host missing-reply copy from an incomplete turn",
  async ({ message, expected }) => {
    state.runWithModelFallbackMock.mockResolvedValueOnce({
      result: {
        payloads: [],
        meta: {
          error: { kind: "incomplete_turn", message, fallbackSafe: false },
          terminalReply: { disposition: "empty" },
          terminalReplyExpectation: "result-required",
        },
      },
      provider: "openai",
      model: "test-model",
      attempts: [],
    });

    const result = await runRawTurn(createRunAgentTurnParams(createFollowupRun()));

    expect(terminalEvents(result.runId)).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ phase: "error", error: expected }),
      }),
    ]);
  },
);

it("records a revoked queued request for the owner without channel delivery", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    await seed();
    const secret = "synthetic-revoked-request-secret";
    const notice =
      "This request was not started because the requester no longer has access to this channel. Review the channel access settings; once access is restored, ask the requester to send the request again.";
    state.runWithModelFallbackMock.mockRejectedValueOnce(
      new ChannelRunAuthorizationError(
        new Error("private policy detail", { cause: new Error(secret) }),
      ),
    );
    const deliver = vi.fn(async () => {});
    const deliverPrepared = vi.fn(async () => {});
    const dispatcher = createReplyDispatcher({ deliver, deliverPrepared });
    const result = await runRawTurn({
      sessionKey: target.sessionKey,
      followupRun: createFollowupRun(target),
      sessionCtx: { Provider: "discord", ChatType: "channel", MessageSid: "queued-request" },
      opts: {
        onBlockReply: async (payload) => {
          dispatcher.sendBlockReply(payload);
        },
        onPreparedBlockReply: async (plan) => {
          dispatcher.sendPreparedReply("block", plan);
        },
        onToolResult: async (payload) => {
          dispatcher.sendToolResult(payload);
        },
      },
    });
    assert(result.outcome.kind === "rejected");
    const terminals = terminalEvents(result.runId);
    expect(terminals).toHaveLength(1);
    const terminal = { ...terminals[0]!, ts: 2_000 };
    expect(terminal.data).toMatchObject({ phase: "error", errorNotice: notice });
    dispatcher.sendFinalReply(result.outcome.payload);
    await dispatcher.waitForIdle();

    await patchSessionEntryCore(target, () => ({
      lifecycleRunId: result.runId,
      activeWriterRunId: result.runId,
    }));
    await persistGatewaySessionLifecycleEvent({ ...target, event: terminal });
    expect(await reports()).toHaveLength(1);
    await persistGatewaySessionLifecycleEvent({ ...target, event: terminal });
    expect(await reports()).toEqual([
      expect.objectContaining({
        customType: "run-failed-before-reply",
        display: true,
        content: notice,
        details: expect.objectContaining({ runId: result.runId }),
      }),
    ]);
    const history = projectChatDisplayMessages(
      await readSessionMessagesAsync(target, { mode: "full", reason: "revoked channel refusal" }),
    );
    expect(history.at(-1)).toMatchObject({
      openclawRunError: { runId: result.runId, summary: notice },
    });
    expect(terminal.data.errorNotice).not.toContain(secret);
    expect(JSON.stringify(history)).not.toContain(secret);
    expect(deliver).not.toHaveBeenCalled();
    expect(deliverPrepared).not.toHaveBeenCalled();
  });
});

it("preserves disabled retry exhaustion through returned provider payloads", async () => {
  const rawError = "429 rate limit exceeded. Please try again in 221ms.";
  const payloads = buildPayloads({
    provider: "external",
    lastAssistant: makeAssistantMessageFixture({
      provider: "external",
      model: "primary",
      errorMessage: rawError,
    }),
    rateLimitRetriesExhausted: 0,
  });
  expect(getReplyPayloadMetadata(payloads[0]!)?.providerFailure).toMatchObject({
    rawError,
    rateLimitRetriesExhausted: 0,
  });
  state.runWithModelFallbackMock.mockResolvedValueOnce({
    result: {
      payloads,
      meta: {
        replayInvalid: true,
        error: { kind: "incomplete_turn", message: rawError, fallbackSafe: false },
      },
    },
    provider: "external",
    model: "primary",
    attempts: [],
  });
  const result = await runTurn(createRunAgentTurnParams(createFollowupRun()));
  const text = JSON.stringify(result);
  expect(text).toContain("recovery is disabled");
  assert(result.kind === "success");
  expect(result.runResult.payloads?.[0]?.text).not.toContain("221ms");
});

it("preserves retry exhaustion through external thrown failures", async () => {
  const rawError = "HTTP 429: An error occurred while processing your request. Try again in 221ms.";
  state.runWithModelFallbackMock.mockRejectedValueOnce(
    new FailoverError(rawError, {
      rawError,
      status: 429,
      reason: "rate_limit",
      rateLimitRetriesExhausted: 9,
    }),
  );
  const payload = await finalPayload({
    ...createRunAgentTurnParams(createFollowupRun()),
    sessionCtx: { Provider: "whatsapp", MessageSid: "message" },
  });
  expect(payload.text).toContain("9 automatic retries");
});

it.each([
  ["rate limit then billing", "rate_limit", "billing", undefined],
  ["billing then listed-model rejection", "billing", "format", MODEL_CHAT_REJECTED_CODE],
] as const)(
  "surfaces billing guidance for mixed-cause fallback exhaustion: %s",
  async (_label, firstReason, lastReason, code) => {
    state.runWithModelFallbackMock.mockRejectedValueOnce(
      new FailoverError(`All models failed (2): first (${firstReason}) | last (${lastReason})`, {
        reason: lastReason,
        code,
        attempts: [
          { provider: "anthropic", model: "claude", error: "first failure", reason: firstReason },
          { provider: "openai", model: "gpt-5.4", error: "last failure", reason: lastReason, code },
        ],
        soonestCooldownExpiry: Date.now() + 60_000,
      }),
    );

    const payload = await finalPayload(createRunAgentTurnParams(createFollowupRun()));

    expect(payload.text).toBe(formatBillingErrorMessage());
    expect(payload.text).not.toContain("All models failed");
    expect(payload.text).not.toContain("last failure");
    expect(payload.text).not.toContain("Rate-limited");
  },
);

it("keeps the provider reset hint when the chain summary exceeds the length guard", async () => {
  // Ordinary provider text must survive the length guard that rejects raw HTML/JSON.
  const hint = "You've hit your session limit \u00b7 resets 6:20pm (Europe/London)";
  const message =
    `All models failed (3): anthropic/claude-opus-5: ${hint} (unknown) | ` +
    `claude-cli/claude-sonnet-5: ${hint} (unknown) | ` +
    "openai/gpt-5.6-sol: Codex error: The usage limit has been reached (rate_limit)";
  expect(message.length).toBeGreaterThan(300);
  state.runWithModelFallbackMock.mockResolvedValueOnce({
    result: { payloads: [], meta: { error: new Error(message) } },
    provider: "anthropic",
    model: "claude-opus-5",
    attempts: [],
  });

  const result = await runTurn(createRunAgentTurnParams(createFollowupRun()));

  const rendered = JSON.stringify(result);
  expect(rendered).toContain("resets 6:20pm (Europe/London)");
  expect(rendered).not.toContain("API rate limit reached. Please try again later.");
});

it("ends quietly when fallback exhaustion wraps a drain error", async () => {
  const replyOperation = runningOperation("wrapped-drain-error");
  state.runWithModelFallbackMock.mockImplementationOnce(async () => {
    markGatewayRestartDraining();
    throw exhausted(new GatewayDrainingError(), "gateway draining");
  });

  try {
    const result = await runRawTurn({ replyOperation });
    expect(result.outcome).toEqual({ kind: "aborted", reason: "restart" });
    expect(replyOperation.result).toEqual({ kind: "aborted", code: "aborted_for_restart" });
  } finally {
    resetGatewayWorkAdmission();
    replyOperation.complete();
  }
});

it("preserves controller restart cancellation when fallback exhaustion wraps its abort", async () => {
  const replyOperation = runningOperation("wrapped-restart-abort");
  const failMock = vi.spyOn(replyOperation, "fail");
  state.runWithModelFallbackMock.mockImplementationOnce(async () => {
    const reason = createAgentRunRestartAbortError();
    expect(replyOperation.abortForRestart()).toBe(true);
    throw exhausted(reason, "agent run aborted for restart");
  });

  try {
    const result = await runRawTurn({ replyOperation });
    expect(result.outcome).toEqual({ kind: "aborted", reason: "restart" });
    expect(replyOperation.result).toEqual({ kind: "aborted", code: "aborted_for_restart" });
    expect(failMock).not.toHaveBeenCalled();
  } finally {
    replyOperation.complete();
  }
});

it("warns that interrupted CLI background work may have completed", () => {
  const payload = buildKnownAgentRunFailureReplyPayload({
    err: createCliTimeoutError(
      { provider: "claude-cli" },
      {
        mode: "overall",
        timeoutSeconds: 600,
        observedActivity: true,
        activeToolCount: 1,
        backgroundTaskCount: 1,
      },
      "cli_overall_timeout",
    ),
    sessionCtx: createMinimalRunAgentTurnParams().sessionCtx,
    resolvedVerboseLevel: "off",
  });

  expect(payload?.text).toContain("Some work may have completed");
  expect(payload?.text).toContain("Check its results before trying again");
  expect(payload?.text).toContain("task time limit in the OpenClaw app settings");
});

it("surfaces Codex app-server bridge failures instead of generic copy", async () => {
  state.runWithModelFallbackMock.mockRejectedValueOnce(
    new Error("codex app-server turn idle timed out waiting for turn/completed"),
  );

  const payload = await finalPayload({});

  expect(payload.text).not.toBe(GENERIC_RUN_FAILURE_TEXT);
  expect(payload.text).toContain("may still be running");
  expect(payload.text).toContain("hasn't confirmed whether the task finished");
});
