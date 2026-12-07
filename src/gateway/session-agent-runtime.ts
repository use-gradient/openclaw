import { resolveEffectiveAgentDir } from "../agents/agent-scope-config.js";
import { getRegisteredAgentHarness } from "../agents/harness/registry.js";
import { resolveLegacyInheritedAuthAgentId } from "../agents/legacy-inherited-auth-dir.js";
import { resolveCliRuntimeExecutionProvider } from "../agents/model-runtime-aliases.js";
import { isCliProvider } from "../agents/model-selection-cli.js";
import { resolveSessionRuntimeOverrideForProvider } from "../agents/session-runtime-compat.js";
import { resolveEffectiveAgentRuntime } from "../agents/thinking-runtime.js";
import { captureRuntimeStateEnvironment } from "../config/paths.js";
import type { SessionEntry } from "../config/sessions.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { resolveSessionPinnedHarnessId } from "../sessions/agent-harness-session-key.js";
import type { GatewayAgentRuntime } from "../shared/session-types.js";

/** Resolves the runtime a session's selected model executes on (CLI backend or embedded). */
export function resolveSessionModelRuntime(params: {
  cfg: OpenClawConfig;
  entry: SessionEntry;
  agentId: string;
  sessionKey: string;
  provider: string;
  model: string;
  preparedEnvironment?: NodeJS.ProcessEnv;
  metadataSnapshot?: PluginMetadataSnapshot | null;
  resolveEmbeddedRuntime?: () => string;
}): string {
  const sessionRuntimeOverride = resolveSessionRuntimeOverrideForProvider(params);
  const pinnedHarnessId = resolveSessionPinnedHarnessId(params.entry);
  const locksPersistedHarness =
    pinnedHarnessId !== undefined && pinnedHarnessId === sessionRuntimeOverride;
  const pinnedCliRuntime =
    !locksPersistedHarness &&
    sessionRuntimeOverride &&
    isCliProvider(sessionRuntimeOverride, params.cfg, params.metadataSnapshot)
      ? sessionRuntimeOverride
      : undefined;
  // When a non-CLI override is active the dispatch path skips CLI aliasing
  // entirely and runs the embedded runtime; the guard must not reject that.
  const cliExecutionProvider =
    pinnedCliRuntime ??
    (sessionRuntimeOverride
      ? undefined
      : resolveCliRuntimeExecutionProvider({
          ...params,
          metadataSnapshot:
            params.metadataSnapshot === null ? { plugins: [] } : params.metadataSnapshot,
          modelId: params.model,
          authProfileId: params.entry.authProfileOverride,
          preparedAuthDirectories: {
            env: params.preparedEnvironment ?? captureRuntimeStateEnvironment(),
            get agentDir() {
              return resolveEffectiveAgentDir(params.cfg, params.agentId, { env: this.env });
            },
            get inheritedAuthDir() {
              return resolveEffectiveAgentDir(
                params.cfg,
                resolveLegacyInheritedAuthAgentId(params.cfg),
                { env: this.env },
              );
            },
          },
        }));
  const useCliExecution =
    pinnedCliRuntime !== undefined ||
    (!sessionRuntimeOverride &&
      isCliProvider(cliExecutionProvider ?? params.provider, params.cfg, params.metadataSnapshot));
  return useCliExecution
    ? (cliExecutionProvider ?? params.provider)
    : (params.resolveEmbeddedRuntime?.() ??
        resolveEffectiveAgentRuntime({
          cfg: params.cfg,
          provider: params.provider,
          modelId: params.model,
          agentScope: { kind: "prepared", agentId: params.agentId },
          sessionKey: params.sessionKey,
          sessionEntry: params.entry,
        }));
}

/** Row projection of a runtime; this Gateway hosts no cloud or device worker placement. */
export function projectSessionAgentRuntime(runtime: GatewayAgentRuntime): GatewayAgentRuntime & {
  cloudPlacementSupported: boolean;
  devicePlacementSupported: boolean;
} {
  const { source, workspaceEnvironment: _previousEnvironment, ...identity } = runtime;
  const workspaceEnvironment = getRegisteredAgentHarness(runtime.id)?.harness.workspaceEnvironment;
  return {
    ...identity,
    // Registered harness metadata can be a managed view; rows own the JSON they freeze.
    ...(workspaceEnvironment ? { workspaceEnvironment: { ...workspaceEnvironment } } : {}),
    cloudPlacementSupported: false,
    devicePlacementSupported: false,
    source,
  };
}
