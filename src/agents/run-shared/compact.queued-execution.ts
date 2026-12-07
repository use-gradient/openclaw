import type { InternalSessionEntry } from "../../config/sessions.js";
import type { SessionTranscriptRuntimeTarget } from "../../config/sessions/session-accessor.js";
import { withSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { type ContextEngineSessionTarget } from "../../context-engine/types.js";
import { isAbortError } from "../../infra/abort-signal.js";
import { isAgentRunDirectAbortReason } from "../run-termination.js";
import { enqueueCompactionInLanes } from "./compact.foreground-work.js";
import type {
  CompactEmbeddedAgentSessionParams,
  QueuedCompactionHostOptions,
} from "./compact.types.js";
import { acceptCompactionSuccessor, requireCompactionWriterEntry } from "./compaction-successor.js";
import type { EmbeddedAgentCompactResult } from "./types.js";
export function createQueuedCompactionAbortedResult(): EmbeddedAgentCompactResult {
  return { ok: false, compacted: false, reason: "compaction aborted" };
}

/**
 * Owns the result of an aborted compaction. The compactor reports an abort either by throwing or
 * as its own failed result, and a Stop while the turn is queued or preparing surfaces as its typed
 * reason. A session Stop of a manual compaction is the user's choice and reads as not compacted;
 * every other abort, and any compaction inside a run, stays a failure.
 */
export async function withQueuedCompactionCancellationResult(
  params: Pick<CompactEmbeddedAgentSessionParams, "abortSignal" | "trigger">,
  run: () => Promise<EmbeddedAgentCompactResult>,
): Promise<EmbeddedAgentCompactResult> {
  const signal = params.abortSignal;
  const stopped = { ok: true, compacted: false, reason: "Stopped before compaction finished." };
  let result: EmbeddedAgentCompactResult;
  try {
    result = await run();
  } catch (error) {
    if (params.trigger === "manual" && isAgentRunDirectAbortReason(error)) {
      return stopped;
    }
    if (!signal?.aborted || (!isAbortError(error) && error !== signal.reason)) {
      throw error;
    }
    result = createQueuedCompactionAbortedResult();
  }
  return params.trigger === "manual" &&
    !result.compacted &&
    isAgentRunDirectAbortReason(signal?.reason)
    ? stopped
    : result;
}

export function projectQueuedCompactionSessionTarget(
  params: CompactEmbeddedAgentSessionParams,
): ContextEngineSessionTarget {
  const agentId = params.sessionTarget?.agentId ?? params.agentId;
  const sessionKey = params.sessionTarget?.sessionKey ?? params.sessionKey;
  const storePath = params.sessionTarget?.storePath;
  return {
    ...(agentId ? { agentId } : {}),
    sessionId: params.sessionTarget?.sessionId ?? params.sessionId,
    ...(sessionKey ? { sessionKey } : {}),
    ...(storePath ? { storePath } : {}),
    ...(params.sessionTarget?.threadId !== undefined
      ? { threadId: params.sessionTarget.threadId }
      : {}),
  };
}

export async function runPrimaryNativeCompactionInLanes<T>(
  params: CompactEmbeddedAgentSessionParams & { sessionTarget: SessionTranscriptRuntimeTarget },
  expectedEntry: Parameters<typeof acceptCompactionSuccessor>[0]["expectedEntry"],
  host: QueuedCompactionHostOptions,
  run: (entry: InternalSessionEntry) => Promise<T>,
): Promise<T> {
  return await enqueueCompactionInLanes(params, async () => {
    host.assertActive?.();
    const entry = await withSessionEntryReadOnlyInWorker(
      { ...params.sessionTarget, readConsistency: "latest" },
      () => host.assertActive?.(),
      async (read) => {
        if (!read.ok) {
          throw read.error;
        }
        return requireCompactionWriterEntry(read.value, expectedEntry);
      },
    );
    host.assertActive?.();
    return run(entry);
  });
}
