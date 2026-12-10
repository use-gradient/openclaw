import { resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { logVerbose } from "../../globals.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { matchPluginCommand } from "../../plugins/commands.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import { resolveSkillCommandInvocation } from "../../skills/discovery/chat-command-invocation.js";
import { isControlCommandMessage } from "../command-detection.js";
import { resolveCommandTurnContext } from "../command-turn-context.js";
import { normalizeCommandBody } from "../commands-registry-normalize.js";
import { listReservedChatSlashCommandNames } from "../commands-registry.data.js";
import type { DispatchReplyOperationCoordinatorParams } from "./dispatch-from-config.types.js";

const skillCommandsLoader = createLazyImportLoader(
  () => import("../../skills/discovery/chat-commands.runtime.js"),
);
let reservedNames: Set<string> | undefined;

/**
 * True when slash text names a Gateway command: built-in (including directives such as
 * `/think`), plugin, or skill. Those run as their own turn. Other slash text, such as a
 * Claude skill like `/ponytail fix it`, is ordinary model input and steers like any message.
 */
export async function isGatewaySlashCommandText(params: {
  text: string;
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey?: string;
  sessionEntry?: SessionEntry;
}): Promise<boolean> {
  const text = params.text.trim();
  const name = text.startsWith("/")
    ? text.slice(1).split(/\s+/u, 1)[0]?.split("@", 1)[0]?.toLowerCase()
    : undefined;
  reservedNames ??= listReservedChatSlashCommandNames();
  if (
    isControlCommandMessage(text, params.cfg) ||
    (name && reservedNames.has(name)) ||
    matchPluginCommand(text)
  ) {
    return true;
  }
  try {
    const skillCommands = await (
      await skillCommandsLoader.load()
    ).prepareSkillCommandsForWorkspace({
      workspaceDir: resolveAgentWorkspaceDir(params.cfg, params.agentId),
      cfg: params.cfg,
      agentId: params.agentId,
      sessionEntry: params.sessionEntry,
      sessionKey: params.sessionKey,
      // A hidden skill still answers in its own turn ("not available").
      includeAllowlistHidden: true,
    });
    return (
      resolveSkillCommandInvocation({
        commandBodyNormalized: normalizeCommandBody(text),
        skillCommands,
      }) !== null
    );
  } catch (err) {
    // Without the skill list, keep the previous behavior: the text runs as its own turn.
    logVerbose(`slash command lookup failed: ${formatErrorMessage(err)}`);
    return true;
  }
}

/** Checks a dispatch's slash turn once; the session entry is read when first asked. */
export function createGatewaySlashCommandTurnCheck(
  params: Pick<
    DispatchReplyOperationCoordinatorParams,
    "agentId" | "cfg" | "ctx" | "dispatchOperationSessionKey" | "operationSessionStoreEntry"
  >,
): () => Promise<boolean> {
  let result: Promise<boolean> | undefined;
  return () =>
    (result ??= isGatewaySlashCommandText({
      text: resolveCommandTurnContext(params.ctx).body ?? "",
      cfg: params.cfg,
      agentId: params.agentId,
      sessionKey: params.dispatchOperationSessionKey,
      sessionEntry: params.operationSessionStoreEntry.entry,
    }));
}
