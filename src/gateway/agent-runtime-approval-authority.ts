import { validateAgentRunDelegatedAuthority } from "../infra/agent-run-registry.js";
import type { AgentRuntimeIdentity } from "./agent-runtime-identity-token.js";
import { isMessageActionTurnCurrent } from "./message-action-turn-capability.js";

export type AgentRuntimeApprovalAuthorityValidator = (identity: AgentRuntimeIdentity) => boolean;

/** Builds the use-time approval gate from the run owner. */
export function createAgentRuntimeApprovalAuthorityValidator(): AgentRuntimeApprovalAuthorityValidator {
  return (identity) =>
    validateAgentRunDelegatedAuthority(identity.delegatedAuthority) &&
    isMessageActionTurnCurrent(identity);
}
