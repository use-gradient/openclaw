import { createCliOnlyRuntimeError } from "../cli-only-runtime.js";
import { runHostPreparedIsolatedCompletion } from "../host-prepared-isolated-completion.js";
import { BUILTIN_AGENT_HARNESS_METADATA } from "./builtin-openclaw-metadata.js";
import type { AgentHarness, AgentHarnessV2 } from "./types.js";

const builtInOpenClawHarnesses = new WeakSet<object>();

export function createOpenClawAgentHarness(): AgentHarnessV2 {
  const harness: AgentHarnessV2 = {
    ...BUILTIN_AGENT_HARNESS_METADATA,
    supportsTurnScopedToolRestrictions: true,
    // The built-in API-model runner was removed: this build runs turns only through claude-cli.
    runAttempt: async () => {
      throw createCliOnlyRuntimeError();
    },
    runIsolatedCompletionV2: runHostPreparedIsolatedCompletion,
    finalizeSettledTurn: async () => {
      throw createCliOnlyRuntimeError();
    },
  };
  builtInOpenClawHarnesses.add(harness);
  return harness;
}

/** Distinguishes the internal runtime from an untrusted harness that copies its public id. */
export function isBuiltInOpenClawAgentHarness(harness: AgentHarness): boolean {
  return builtInOpenClawHarnesses.has(harness);
}
