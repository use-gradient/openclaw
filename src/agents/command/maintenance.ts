import type { SessionEntry } from "../../config/sessions/types.js";
import {
  prepareAgentCommandExecutionIdentity,
  type AgentCommandAdmissionIngress,
} from "../agent-command-execution-identity.js";
import type { EmbeddedModelSelection } from "./model-selection.js";
import type { PreparedAgentCommandExecution } from "./prepare.js";
import type { EmbeddedSessionState } from "./session-preparation.js";
import type { AgentCommandOpts } from "./types.js";

type CommandPreflight = {
  prepared: PreparedAgentCommandExecution;
  opts: AgentCommandOpts;
  sessionEntry?: SessionEntry;
  embeddedSessionState: EmbeddedSessionState;
  modelSelection: EmbeddedModelSelection;
  lifecycleGeneration: string;
  onCommittedSessionId: (sessionId: string) => void;
};

/** Bind recovery and runtime preparation to the accepted preflight successor. */
export async function prepareCommandForegroundRun(
  params: CommandPreflight & {
    ingress: AgentCommandAdmissionIngress;
    suppressVisibleSessionEffects: boolean;
  },
) {
  // Preflight memory flush and compaction never ran for CLI runtimes; the entry passes through.
  const entry = params.sessionEntry;
  const prepared = {
    ...params.prepared,
    ...(entry ? { sessionId: entry.sessionId, sessionEntry: entry } : {}),
  };
  params.modelSelection.sessionEntry = entry;
  params.embeddedSessionState.sessionEntry = entry;
  return {
    prepared,
    admission: prepareAgentCommandExecutionIdentity({
      opts: params.opts,
      prepared,
      ingress: params.ingress,
      lifecycleGeneration: params.lifecycleGeneration,
    }),
  };
}
