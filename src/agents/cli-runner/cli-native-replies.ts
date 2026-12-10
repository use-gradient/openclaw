import { isAbortError } from "../../infra/abort-signal.js";
import type { CliNativeReply } from "../cli-output-contracts.js";
import { persistCliAssistantTranscript } from "./cli-run-transcript.js";
import type { RunCliAgentParams } from "./types.js";

/** One attempt's completed Claude text records; a failed attempt still keeps them. */
export function collectCliNativeReplies(runParams: RunCliAgentParams, modelId: string) {
  const replies = new Map<string, CliNativeReply>();
  const flushed = new Set<string>();
  let flushing = Promise.resolve();
  // History orders local rows by write order, so a steered user turn saved mid-run would
  // land above replies that are only saved at run end. Save each completed reply first,
  // one at a time, with the run-end key and timestamp; the run-end write then deduplicates.
  // Accepted edge cases: a Stop hook can still reject a reply saved this way, and a paused
  // (yielded) run's progress row repeats the replies saved before the steer.
  const flush = async () => {
    for (const reply of replies.values()) {
      if (flushed.has(reply.externalId)) {
        continue;
      }
      const saved = await persistCliAssistantTranscript({
        runParams,
        text: reply.text,
        modelId,
        nativeIdentity: { cliSessionId: reply.cliSessionId, externalId: reply.externalId },
        interim: true,
        stopReason: "stop",
        timestamp: reply.timestamp,
      });
      if (saved.owned) {
        flushed.add(reply.externalId);
      }
    }
  };
  const flushes =
    runParams.persistAssistantTranscript &&
    runParams.sessionKey &&
    runParams.currentInboundEventKind !== "room_event" &&
    // Message-tool replies are matched against the run's sends only at run end.
    runParams.sourceReplyDeliveryMode !== "message_tool_only";
  return {
    replies,
    flushed,
    callbacks: {
      onNativeReply: (reply: CliNativeReply) => replies.set(reply.externalId, reply),
      onNativeReplyRejected: (externalId: string) => replies.delete(externalId),
      ...(flushes
        ? {
            beforeSteeredUserTurnPersist: () => {
              const next = flushing.then(flush);
              flushing = next.catch(() => undefined);
              return next;
            },
          }
        : {}),
    },
    persistFailed: (error: unknown) =>
      persistCliAssistantTranscript({
        runParams,
        text: "",
        modelId,
        stopReason: isAbortError(error) ? "aborted" : "error",
        nativeReplies: replies.values(),
      }),
  };
}
