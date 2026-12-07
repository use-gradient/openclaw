import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolvePreparedSandboxRuntimeStatus } from "./sandbox/runtime-status.js";
import type { SandboxToolPolicy } from "./sandbox/types.js";

/** Project saved sandbox policy without preparing a runtime or borrowing viewer authority. */
export async function resolveSessionToolPreviewSandboxPolicy(params: {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  sessionEntry:
    | Pick<SessionEntry, "sessionId" | "sandbox" | "sandboxMode" | "createdActor">
    | undefined;
}): Promise<SandboxToolPolicy | undefined> {
  const sandbox = resolvePreparedSandboxRuntimeStatus({
    cfg: params.cfg,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    preparedSessionEntry: params.sessionEntry ?? null,
  });
  return sandbox.sandboxed ? sandbox.toolPolicy : undefined;
}
