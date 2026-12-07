/** Handles /new and /reset command flows, including soft reset. */
import { clearAllCliSessions } from "../../agents/cli-session.js";
import { updateSessionEntry } from "../../config/sessions/session-accessor.js";
import { logVerbose } from "../../globals.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { isResetAuthorizedForContext } from "../command-auth.js";
import { commandReply } from "./command-gates.js";
import { emitResetCommandHooks, type ResetCommandAction } from "./commands-reset-hooks.js";
import { parseSoftResetCommand } from "./commands-reset-mode.js";
import type { CommandHandlerResult, HandleCommandsParams } from "./commands-types.js";

type ResetCommandParams = Omit<
  HandleCommandsParams,
  "resolvedThinkLevel" | "resolvedReasoningLevel"
>;

async function isResetAuthorized(params: ResetCommandParams): Promise<boolean> {
  return isResetAuthorizedForContext({
    ctx: params.ctx,
    cfg: params.cfg,
    commandAuthorized: params.command.isAuthorizedSender || params.ctx.CommandAuthorized === true,
  });
}

/** Handles reset/new commands or returns null when another command handler should continue. */
export async function maybeHandleResetCommand(
  params: ResetCommandParams,
): Promise<CommandHandlerResult | null> {
  const resetMatch = params.command.commandBodyNormalized.match(/^\/(new|reset)(?:\s|$)/i);
  if (!resetMatch) {
    return null;
  }
  if (!(await isResetAuthorized(params))) {
    logVerbose(
      `Ignoring /${resetMatch[1]} from unauthorized sender: ${params.command.senderId || "<unknown>"}`,
    );
    // Internal ingress can forward replies externally; keep those denials silent too.
    return isInternalMessageChannel(params.ctx.Provider || params.ctx.Surface) &&
      isInternalMessageChannel(params.command.channel)
      ? commandReply(
          "⚠️ You are not authorized to reset this session. Gateway resets require operator.admin and command access. Ask your administrator to reset it, or send your message without the command.",
        )
      : { shouldContinue: false };
  }
  const softReset = parseSoftResetCommand(params.command.commandBodyNormalized);
  const commandAction: ResetCommandAction =
    resetMatch[1]?.toLowerCase() === "reset" ? "reset" : "new";
  const resetTail = params.command.commandBodyNormalized.slice(resetMatch[0].length).trimStart();
  if (softReset.matched) {
    const targetSessionEntry = params.sessionStore?.[params.sessionKey] ?? params.sessionEntry;
    const previousSessionEntry =
      params.previousSessionEntry ?? (targetSessionEntry ? { ...targetSessionEntry } : undefined);
    if (targetSessionEntry) {
      const now = Date.now();
      clearAllCliSessions(targetSessionEntry);
      if (params.sessionEntry && params.sessionEntry !== targetSessionEntry) {
        clearAllCliSessions(params.sessionEntry);
        params.sessionEntry.updatedAt = now;
        params.sessionEntry.lastInteractionAt = now;
      }
      targetSessionEntry.updatedAt = now;
      targetSessionEntry.lastInteractionAt = now;
      if (params.sessionStore && params.sessionKey) {
        params.sessionStore[params.sessionKey] = targetSessionEntry;
      }
      if (params.storePath && params.sessionKey) {
        await updateSessionEntry(
          {
            storePath: params.storePath,
            sessionKey: params.sessionKey,
          },
          (entry) => {
            const next = { ...entry };
            clearAllCliSessions(next);
            return {
              cliSessionBindings: next.cliSessionBindings,
              cliSessionIds: next.cliSessionIds,
              claudeCliSessionId: next.claudeCliSessionId,
              updatedAt: now,
              lastInteractionAt: now,
            };
          },
          { consumePendingReset: true },
        );
      }
    }

    await emitResetCommandHooks({
      ...params,
      action: "reset",
      sessionEntry: targetSessionEntry,
      previousSessionEntry,
      onObservedReplyDelivery: params.opts?.onObservedReplyDelivery,
    });
    params.command.softResetTriggered = true;
    params.command.softResetTail = softReset.tail;
    return null;
  }

  const targetSessionEntry = params.sessionStore?.[params.sessionKey] ?? params.sessionEntry;

  const hookResult = await emitResetCommandHooks({
    ...params,
    action: commandAction,
    sessionEntry: targetSessionEntry,
    onObservedReplyDelivery: params.opts?.onObservedReplyDelivery,
  });
  if (!resetTail) {
    return hookResult.routedReply
      ? { shouldContinue: false }
      : commandReply({
          text: commandAction === "reset" ? "✅ Session reset." : "✅ New session started.",
          isStatusNotice: true,
        });
  }
  return null;
}
