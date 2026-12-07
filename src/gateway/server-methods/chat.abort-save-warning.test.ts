// Preserve registry mocks before the cancellation entrypoints load.
// oxfmt-ignore
import { useChatAbortRegistryFixture } from "./chat.abort-registry.test-support.js";
import { expect, it, vi } from "vitest";
import { useSqliteWorkerFault } from "../../../test/helpers/sqlite-worker-fault.js";
import * as subagentKill from "../../agents/subagents/registry/subagent-control-kill.js";
import { getRuntimeConfig } from "../../config/config.js";
import {
  loadSessionEntry,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-contract.js";
import {
  handleChatAbortRequest,
  handleChatAbortRequestWithLifecycle,
} from "./chat-abort-handler.js";
import {
  armTestProducer,
  createAbortTestRunState,
  createActiveRun,
  createChatAbortContext,
  invokeChatAbortHandler,
} from "./chat.abort.test-helpers.js";

// Reject only this run's abort reply on the connection that writes the transcript.
const saveFault = useSqliteWorkerFault([
  {
    name: "reject_abort_reply",
    match: /^insert into transcript_events\b/u,
    sql:
      "CREATE TEMP TRIGGER reject_abort_reply BEFORE INSERT ON transcript_events " +
      "WHEN json_extract(NEW.event_json, '$.message.openclawAbort.runId') = 'run-save-failure' " +
      "BEGIN SELECT RAISE(ABORT, 'fixture transcript write failed'); END",
  },
]);

const fixture = useChatAbortRegistryFixture();

async function queueCollector(sessionKey: string, groupId: string, runId: string) {
  fixture.queueRun({
    groupId,
    runId,
    start: vi.fn(async () => {}),
    activeRunIds: ["occupied-slot"],
  });
  await fixture.registerRun({
    runId,
    childSessionKey: sessionKey,
    childAgentId: "main",
    sessionEntry: loadSessionEntry({ agentId: "main", sessionKey }),
    requesterSessionKey: "agent:main:main",
    requesterDisplayKey: "main",
    task: "queued collector",
    queued: true,
    expectsCompletionMessage: false,
  });
  await fixture.settle();
}

it.each(["run", "session"] as const)(
  "reports a failed SQLite append through the chat error event (%s Stop)",
  async (route) => {
    const scope = {
      agentId: "main",
      sessionKey: "agent:main:subagent:save-warning",
      sessionId: "save-warning-session",
    };
    await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: Date.now() });
    saveFault.enable();
    const runId = "run-save-failure";
    const active = createActiveRun(scope.sessionKey, scope);
    const context = createChatAbortContext({
      getRuntimeConfig,
      getSessionEventSubscriberConnIds: () => new Set(),
      sources: [[runId, active]],
      chatRunState: createAbortTestRunState([[runId, { buffer: "Already streamed reply" }]]),
    });
    armTestProducer(context, runId, active);
    const respond = await invokeChatAbortHandler({
      handler: handleChatAbortRequest,
      context,
      client: { connId: "save-warning-owner", connect: { scopes: ["operator.admin"] } },
      request: { sessionKey: scope.sessionKey, ...(route === "run" ? { runId } : {}) },
    });
    expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ aborted: true }));
    await expect(active.adapter.abortedPartialSave).resolves.toContain(
      "could not be saved to history",
    );
    // The fixture's SQLite trigger, not snapshot preparation, refused the write.
    expect(context.logGateway.warn).toHaveBeenCalledWith(
      expect.stringContaining("fixture transcript write failed"),
    );
    expect(context.broadcast).toHaveBeenCalledWith(
      "chat",
      expect.objectContaining({
        runId,
        state: "error",
        stopReason: "aborted-partial-persistence-failed",
      }),
      expect.anything(),
    );
    expect(JSON.stringify(await loadTranscriptEvents(scope))).not.toContain(
      "Already streamed reply",
    );
  },
);
