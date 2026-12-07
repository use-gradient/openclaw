import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { listAgentIds } from "../agent-scope-config.js";
import type { SpawnedToolContext } from "../spawned-context.js";
import {
  describeSubagentSpawnTargetParameter,
  resolveSubagentSpawnTargetConfig,
} from "../subagents/spawn/subagent-target-policy.js";

/**
 * Describe the `sessions_spawn` `agentId` parameter for the requester's admitted targets.
 * Returns undefined when there is no target choice worth describing.
 */
export function describeSessionsSpawnAgentId(params: {
  cfg: OpenClawConfig;
  requesterAgentId?: string;
  collectDefaultAgentId?: string;
  /** Inherited sender restrictions; they narrow the admitted targets. */
  spawnContext?: Pick<SpawnedToolContext, "inheritedToolPolicySource">;
}): string | undefined {
  const requesterAgentId = params.requesterAgentId ?? "";
  const { inheritedToolPolicySource } = params.spawnContext ?? {};
  return describeSubagentSpawnTargetParameter({
    requesterAgentId,
    ...resolveSubagentSpawnTargetConfig(params.cfg, requesterAgentId),
    configuredAgentIds: listAgentIds(params.cfg),
    collectDefaultAgentId: params.collectDefaultAgentId,
    inheritedToolPolicySource,
  });
}
