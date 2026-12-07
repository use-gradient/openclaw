import type { ReplyOperation } from "../../sessions/session-controller.js";

const STALLED_TURN_NOTICE_TEXT =
  "⚠️ This turn was interrupted because it stopped making progress. Please try again.";
const RATE_LIMITED_TURN_NOTICE_TEXT =
  "⚠️ This turn was stopped while the model provider was rate-limiting requests. Please try again in a few minutes.";

/** Last-resort feedback once no continuation can answer a stalled turn. */
export function resolveStalledTurnNoticeText(operation: ReplyOperation | undefined): string {
  return operation?.staleExpiryReason === "rate_limited"
    ? RATE_LIMITED_TURN_NOTICE_TEXT
    : STALLED_TURN_NOTICE_TEXT;
}

/** A stale watchdog expired this operation before it delivered output: the user saw nothing. */
export function isReplyOperationStalledBeforeOutput(
  operation: ReplyOperation | undefined,
): boolean {
  return (
    operation?.result?.kind === "failed" &&
    !operation.sourceReplyDelivered &&
    operation.result.code === "run_stalled" &&
    (operation.staleExpiryReason === "no_activity" ||
      operation.staleExpiryReason === "rate_limited" ||
      operation.staleExpiryReason === "stuck_recovery")
  );
}
