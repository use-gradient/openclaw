import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { BindingTargetKind } from "../../infra/outbound/session-binding.types.js";
import { isAcpSessionKey } from "../../routing/session-key.js";

/** Resolves the stored target kind without mistaking main/global aliases for ordinary sessions. */
export async function resolveThreadBindingTargetKind(params: {
  cfg: OpenClawConfig;
  targetSessionKey: string;
  targetKind: BindingTargetKind;
  agentId?: string;
  metadata?: Record<string, unknown>;
  channel: string;
  assertCurrent: () => void;
}): Promise<BindingTargetKind | "acp"> {
  params.assertCurrent();
  if (params.targetKind !== "session") {
    return params.targetKind;
  }
  if (isAcpSessionKey(params.targetSessionKey)) {
    return "acp";
  }
  return "session";
}
