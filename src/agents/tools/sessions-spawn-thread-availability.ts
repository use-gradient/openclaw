import { supportsThreadBindingSpawn } from "../../channels/conversation-resolution.js";
import { resolveThreadBindingSpawnPolicy } from "../../channels/thread-bindings-policy.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";

/** Whether the requester's channel can bind a new native child to a thread. */
export function resolveSessionsSpawnThreadAvailability(opts?: {
  config?: OpenClawConfig;
  agentChannel?: string;
  agentAccountId?: string;
}): boolean {
  const channel = opts?.agentChannel;
  const cfg = opts?.config;
  if (!channel || !cfg || !supportsThreadBindingSpawn(channel)) {
    return false;
  }
  const policy = resolveThreadBindingSpawnPolicy({
    cfg,
    channel,
    accountId: opts?.agentAccountId,
    kind: "subagent",
  });
  return policy.enabled && policy.spawnEnabled;
}
