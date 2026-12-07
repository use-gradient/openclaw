import { createOpenClawAgentHarness } from "./builtin-openclaw.js";
import {
  resolveAgentHarnessSelectionDecision,
  type AgentHarnessSelectionParams,
  type AgentHarnessSelectionDecisionParams,
  type AgentHarnessSelectionDecision as AgentHarnessSelectionFact,
  type AgentHarnessPreparedModelProvider,
} from "./selection-decision.js";
import type { AgentHarness } from "./types.js";

export { resolveAvailableAgentHarnessPolicy } from "./availability.js";

type AgentHarnessSelectionDecision = Omit<AgentHarnessSelectionFact, "harness"> & {
  harness: AgentHarness;
};

export function selectAgentHarness(params: AgentHarnessSelectionParams): AgentHarness {
  return selectAgentHarnessDecision(params).harness;
}

/** Selects one harness that can preserve every prepared route/auth retry candidate. */
export function selectAgentHarnessForPreparedModelProviders(
  params: Omit<AgentHarnessSelectionParams, "modelProvider"> & {
    modelProviders: readonly AgentHarnessPreparedModelProvider[];
  },
): AgentHarness {
  const { modelProviders, ...selectionParams } = params;
  if (modelProviders.length === 0) {
    return selectAgentHarness(selectionParams);
  }
  const decisions = modelProviders.map((modelProvider) =>
    selectAgentHarnessDecision({
      ...selectionParams,
      modelProvider,
      preparedModelProvider: true,
    }),
  );
  const first = decisions[0];
  if (
    !first ||
    decisions.every((decision) => decision.selectedHarnessId === first.selectedHarnessId)
  ) {
    return first?.harness ?? selectAgentHarness(selectionParams);
  }
  // One embedded runtime owns the complete retry set. Auto selection and plugin-declared
  // fallbacks may resolve individual prepared routes to different harnesses.
  return (
    decisions.find((decision) => decision.selectedHarnessId === "openclaw")?.harness ??
    createOpenClawAgentHarness()
  );
}

function selectAgentHarnessDecision(
  params: AgentHarnessSelectionDecisionParams,
): AgentHarnessSelectionDecision {
  const selection = resolveAgentHarnessSelectionDecision(params);
  return {
    ...selection,
    harness: selection.builtIn ? createOpenClawAgentHarness() : selection.harness,
  };
}
