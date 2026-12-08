import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { releaseSessionControllerClaim } from "../../sessions/session-controller.mailbox.js";
import { isSessionRunActive } from "../../sessions/session-controller.queries.js";
import { withTestDir } from "../../test-helpers/temp-dir.js";
import {
  createDirectRuntimeReplyParams,
  directSessionKey,
} from "./agent-runner-direct-runtime-config.test-fixtures.js";
import type { AgentTurnParams, EmbeddedAgentRunResult } from "./agent-runner-execution.types.js";
import * as agentRunnerResult from "./agent-runner-result.js";
import {
  REPLY_OPERATION_RUN_STATE,
  type ReplyOperationRunState,
} from "./reply-operation-run-state.js";
import { resolveReplyOperationAgentTurn } from "./reply-operation-run-state.test-support.js";

const freshCfg = { runtimeFresh: true };
const sentinelError = new Error("stop-after-preflight");

const { resolveQueuedReplyExecutionConfigMock, executeAgentTurnMock, enqueueFollowupRunMock } =
  vi.hoisted(() => ({
    resolveQueuedReplyExecutionConfigMock: vi.fn(),
    executeAgentTurnMock: vi.fn(),
    enqueueFollowupRunMock: vi.fn(),
  }));

vi.mock("./agent-runner-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-runner-utils.js")>()),
  resolveQueuedReplyExecutionConfig: resolveQueuedReplyExecutionConfigMock,
}));

vi.mock("./agent-runner-execution.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-runner-execution.js")>()),
  executeAgentTurn: executeAgentTurnMock,
}));

vi.mock("./queue.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./queue.js")>()),
  enqueueFollowupRun: enqueueFollowupRunMock,
}));

const { runReplyAgent } = await import("./agent-runner-run.js");

async function createStoredRuntime(tempDir: string, overrides: Partial<SessionEntry> = {}) {
  const runtime = createDirectRuntimeReplyParams();
  const { replyParams, followupRun } = runtime;
  const sessionKey = directSessionKey;
  const sessionEntry: SessionEntry = { sessionId: "session-1", updatedAt: 1, ...overrides };
  const storePath = join(tempDir, "sessions.json");
  const scope = { agentId: "main", sessionId: sessionEntry.sessionId, sessionKey, storePath };
  await replaceSessionEntry(scope, sessionEntry);
  Object.assign(replyParams, {
    sessionKey,
    storePath,
    sessionEntry,
    sessionStore: { [sessionKey]: sessionEntry },
  });
  followupRun.run.config = { ...followupRun.run.config, session: { store: storePath } };
  return { ...runtime, sessionKey, sessionEntry, storePath, scope };
}

function settledTurn(
  runId: string,
  result: EmbeddedAgentRunResult = { payloads: [], meta: { durationMs: 0 } },
) {
  return {
    runId,
    outcome: {
      kind: "settled",
      status: "ok",
      result,
      resolved: { provider: "openai", model: "gpt-5.4" },
      fallback: { exhausted: false, attempts: [] },
      autoCompactionCount: 0,
      didLogHeartbeatStrip: false,
    },
  };
}

describe("runReplyAgent runtime config", () => {
  beforeEach(() => {
    resolveQueuedReplyExecutionConfigMock.mockReset();
    executeAgentTurnMock.mockReset();
    enqueueFollowupRunMock.mockReset();

    resolveQueuedReplyExecutionConfigMock.mockResolvedValue(freshCfg);
    executeAgentTurnMock.mockResolvedValue({
      runId: "runtime-config-test",
      outcome: { kind: "rejected", payload: { text: "main reply" } },
    });
  });

  it.each(["completed", "failed"] as const)(
    "reports one %s terminal outcome after finalization settles",
    async (outcome) => {
      const { replyParams } = createDirectRuntimeReplyParams();
      const onAgentRunTerminalOutcome = vi.fn();
      replyParams.opts = { onAgentRunTerminalOutcome };
      executeAgentTurnMock.mockImplementationOnce(async (params: AgentTurnParams) => {
        params.opts?.onAgentRunTerminalOutcome?.("completed");
        return settledTurn("runtime-config-test");
      });
      const finalize = vi
        .spyOn(agentRunnerResult, "finalizeReplyAgentRun")
        .mockImplementationOnce(async () => {
          expect(onAgentRunTerminalOutcome).not.toHaveBeenCalled();
          if (outcome === "failed") {
            throw sentinelError;
          }
          return { text: "done" };
        });
      try {
        if (outcome === "failed") {
          await expect(runReplyAgent(replyParams)).rejects.toBe(sentinelError);
        } else {
          await expect(runReplyAgent(replyParams)).resolves.toEqual({ text: "done" });
        }
        expect(onAgentRunTerminalOutcome).toHaveBeenCalledExactlyOnceWith(outcome);
      } finally {
        finalize.mockRestore();
      }
    },
  );

  it("reports a queued recovery failure after the parent terminal outcome", async () => {
    await withTestDir({ prefix: "openclaw-terminal-recovery-" }, async (tempDir) => {
      const { replyParams, followupRun, sessionEntry, storePath } = await createStoredRuntime(
        tempDir,
        {
          lifecycleRevision: "terminal-recovery",
        },
      );
      const onAgentRunTerminalOutcome = vi.fn();
      followupRun.run.workspaceDir = tempDir;
      followupRun.runObservers = { onAgentRunTerminalOutcome };
      replyParams.opts = {
        sourceReplyDeliveryMode: "message_tool_only",
        onAgentRunTerminalOutcome,
        onBlockReply: vi.fn(async () => {}),
      };
      resolveQueuedReplyExecutionConfigMock.mockResolvedValue({
        ...freshCfg,
        session: { store: storePath },
        messages: { visibleReplies: "message_tool" },
      });
      enqueueFollowupRunMock.mockReturnValue(true);
      const finalText = "This is the substantive reply that still needs to reach the user. ".repeat(
        8,
      );
      executeAgentTurnMock
        .mockImplementationOnce(async (params: AgentTurnParams) => {
          params.opts?.onAgentRunTerminalOutcome?.("completed");
          return settledTurn("parent-turn", {
            payloads: [{ text: finalText }],
            meta: {
              durationMs: 0,
              finalAssistantVisibleText: finalText,
              terminalReply: { disposition: "visible", text: finalText },
            },
          });
        })
        .mockImplementationOnce(async (params: AgentTurnParams) => {
          params.opts?.onAgentRunTerminalOutcome?.("failed");
          return {
            runId: "recovery-turn",
            outcome: { kind: "rejected", payload: { text: "Recovery failed", isError: true } },
          };
        });

      await runReplyAgent(replyParams);
      expect(onAgentRunTerminalOutcome.mock.calls).toEqual([["completed"]]);
      expect(isSessionRunActive(sessionEntry.sessionId)).toBe(false);
      expect(enqueueFollowupRunMock).toHaveBeenCalledOnce();
      const queuedCall = enqueueFollowupRunMock.mock.calls[0] as
        | Parameters<typeof import("./queue.js").enqueueFollowupRun>
        | undefined;
      if (!queuedCall?.[4]) {
        throw new Error("Expected the queued recovery runner");
      }
      expect(queuedCall[1].strandedReplyRetry).toBe(true);
      try {
        await queuedCall[4](queuedCall[1]);

        expect(queuedCall[1].controllerInput?.claim).toBeDefined();
        expect(onAgentRunTerminalOutcome.mock.calls).toEqual([["completed"], ["failed"]]);
        expect(isSessionRunActive(sessionEntry.sessionId)).toBe(false);
      } finally {
        // This direct invocation also owns the claim cleanup normally performed by the queue drain.
        const claim = queuedCall[1].controllerInput?.claim;
        if (claim) {
          releaseSessionControllerClaim(claim);
          await claim.settlement.promise;
        }
      }
    });
  });

  it("records an aborted user agent turn as cancellation", async () => {
    const { replyParams } = createDirectRuntimeReplyParams();
    const runState: ReplyOperationRunState = {};
    replyParams.opts = { [REPLY_OPERATION_RUN_STATE]: runState };
    executeAgentTurnMock.mockResolvedValue({
      runId: "cancelled-runtime-config-test",
      outcome: { kind: "aborted", reason: "user" },
    });

    await runReplyAgent(replyParams);

    expect(resolveReplyOperationAgentTurn(runState)).toBe("cancelled");
  });

  it("does not resolve secrets before the enqueue-followup queue path", async () => {
    const { replyParams } = createDirectRuntimeReplyParams({
      shouldFollowup: true,
      isActive: true,
      queueMode: "followup",
    });
    const runState: ReplyOperationRunState = {};
    replyParams.opts = { [REPLY_OPERATION_RUN_STATE]: runState };
    enqueueFollowupRunMock.mockReturnValueOnce(true);

    await expect(runReplyAgent(replyParams)).resolves.toBeUndefined();

    expect(runState.admission).toEqual({ status: "accepted", mode: "followup" });
    expect(resolveQueuedReplyExecutionConfigMock).not.toHaveBeenCalled();
    expect(enqueueFollowupRunMock).toHaveBeenCalledOnce();
  });
});
