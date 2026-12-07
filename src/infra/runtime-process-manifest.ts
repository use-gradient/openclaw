import { posix } from "node:path";

// Keep subprocess metadata independent of executable launcher declarations.
export function createRuntimeProcessEntrypoints(currentModuleUrl: string) {
  const runtimeProcessEntrypoint = (
    path: string,
    distModulePath = path,
    extension = ".js",
    sourceExtension?: ".ts" | ".mts" | ".mjs",
  ) =>
    ({
      currentModuleUrl,
      sourceModulePath: `src/${path}${sourceExtension ?? ".ts"}`,
      sourceExtension,
      sourceWorkerName: posix.relative("/infra", `/${path}`),
      distWorkerPath: `${distModulePath}${extension}`,
    }) as const;
  const loaderFreeEntrypoint = (modulePath: string) =>
    runtimeProcessEntrypoint(modulePath, undefined, undefined, ".mjs");

  return {
    workerThreadLoader: loaderFreeEntrypoint("infra/runtime-worker-loader"),
    daemonRuntimeProbe: runtimeProcessEntrypoint("infra/daemon-runtime-probe.entry"),
    pluginToolsServe: runtimeProcessEntrypoint("mcp/plugin-tools-serve"),
    openclawToolsServe: runtimeProcessEntrypoint("mcp/openclaw-tools-serve"),
    doctorDatabaseEngineInspection: runtimeProcessEntrypoint(
      "commands/doctor-database-engine-inspection.worker",
    ),
    doctorDatabaseBloat: runtimeProcessEntrypoint("commands/doctor-db-bloat.worker"),
    backupDatabaseDiscovery: runtimeProcessEntrypoint("infra/backup-database-discovery.worker"),
    sqliteHeaderProbe: runtimeProcessEntrypoint("infra/sqlite-header-probe.worker"),
    backupGzip: runtimeProcessEntrypoint("infra/backup-gzip.worker"),
    managedHandoffEngine: runtimeProcessEntrypoint(
      "infra/update-managed-service-handoff-engine.worker",
    ),
    stallObserver: runtimeProcessEntrypoint("logging/diagnostic-stall-observer.worker"),
    fileLog: runtimeProcessEntrypoint("logging/logger-file.worker"),
    systemCaWarmup: runtimeProcessEntrypoint("gateway/system-ca-warmup.worker"),
    openclawIdTunnel: runtimeProcessEntrypoint("gateway/openclaw-id/tunnel-child/entry"),
    shutdownHardExit: loaderFreeEntrypoint("cli/gateway-cli/shutdown-hard-exit.worker"),
    packageIntegrityHasher: runtimeProcessEntrypoint(
      "infra/package-update-integrity-hasher.worker",
    ),
    packageLocalOverrides: runtimeProcessEntrypoint("infra/package-local-overrides.worker"),
    directoryWatchHost: runtimeProcessEntrypoint("infra/directory-watch-host.worker"),
    directoryWatchParent: runtimeProcessEntrypoint("infra/directory-watch-parent.worker"),
    packageActivationRecovery: runtimeProcessEntrypoint(
      "infra/package-update-activation-sealed",
      "package-update-activation-recovery",
      ".mjs",
    ),
    managedHandoffRuntime: runtimeProcessEntrypoint(
      "infra/update-managed-service-handoff-sealed",
      "managed-handoff-runtime",
      ".mjs",
    ),
    sqliteVector: runtimeProcessEntrypoint("infra/database-engine/sqlite-vector.child"),
    secretEgressProxy: runtimeProcessEntrypoint("secrets/egress-proxy/proxy.worker"),
    codeModeNode: runtimeProcessEntrypoint("agents/code-mode-node.worker"),
    cronReadOnly: runtimeProcessEntrypoint("cron/store/read-only.worker"),
    stateRead: runtimeProcessEntrypoint("state/openclaw-state-read.worker"),
    workerNativeLifecycle: runtimeProcessEntrypoint("infra/worker-native-lifecycle.worker"),
    sharedWorkerHost: runtimeProcessEntrypoint("infra/shared-worker-host.worker"),
    spawnBroker: runtimeProcessEntrypoint("process/spawn-broker/worker"),
    cronStreamMatcher: runtimeProcessEntrypoint("gateway/cron-stream-matcher.worker"),
    controlUiFile: runtimeProcessEntrypoint("gateway/control-ui-file.worker"),
    publicSessionCard: runtimeProcessEntrypoint("gateway/control-ui-public-session-card.worker"),
    nativeHookRelayClient: runtimeProcessEntrypoint(
      "agents/harness/native-hook-relay-client.worker",
    ),
    computerHost: runtimeProcessEntrypoint("gateway/desktop/computer.worker"),
    imageProcessor: runtimeProcessEntrypoint("media/image-processor.worker"),
    fileToolPlanning: runtimeProcessEntrypoint("agents/sessions/tools/file-tool-planning.worker"),
    fileToolRead: runtimeProcessEntrypoint("agents/sessions/tools/read-file.worker"),
    attachmentProcessor: runtimeProcessEntrypoint("media/attachment-processor.worker"),
    widgetScriptSyntax: runtimeProcessEntrypoint("canvas/widget-script-syntax.worker"),
    gitOperations: runtimeProcessEntrypoint("infra/git-operation.worker"),
    gitPackCleanup: runtimeProcessEntrypoint("agents/worktrees/git-pack-cleanup.worker"),
    fsSafeCopy: runtimeProcessEntrypoint("infra/fs-safe-copy.worker"),
    execRealpath: runtimeProcessEntrypoint("infra/exec-realpath.worker"),
    sharedStateStore: runtimeProcessEntrypoint("state/openclaw-state.worker"),
    clientCredentials: runtimeProcessEntrypoint("infra/client-credential.worker"),
    secretFileRead: runtimeProcessEntrypoint("infra/secret-file-read.worker"),
    ttsPreferences: runtimeProcessEntrypoint("tts/tts-settings-write.worker"),
    authProfileInlineUsage: runtimeProcessEntrypoint("agents/auth-profiles/inline-usage.worker"),
    pluginModelCatalogRead: runtimeProcessEntrypoint("agents/plugin-model-catalog-read.worker"),
    pluginModelCatalogCredentials: runtimeProcessEntrypoint("agents/plugin-model-catalog.worker"),
    pluginCaptureNativeResource: runtimeProcessEntrypoint("plugins/plugin-capture-native-resource"),
    pluginGenerationPreparation: runtimeProcessEntrypoint(
      "plugins/plugin-generation-preparation.worker",
    ),
    agentDatabaseExecution: runtimeProcessEntrypoint("state/openclaw-agent-execution.worker"),
    workspaceMemory: runtimeProcessEntrypoint(
      "agents/workspace-memory-worker-entry",
      "agents/workspace-memory.worker",
    ),
    localAgentAvatar: runtimeProcessEntrypoint("agents/identity-avatar-file.worker"),
    identityFile: runtimeProcessEntrypoint("agents/identity-file.worker"),
    workspaceSkills: runtimeProcessEntrypoint(
      "agents/workspace-skills-worker-entry",
      "agents/workspace-skills.worker",
    ),
    skillsDiscovery: runtimeProcessEntrypoint("skills/runtime/discovery.worker"),
    boardStore: runtimeProcessEntrypoint("boards/sqlite-board-store.worker"),
    progressCardStore: runtimeProcessEntrypoint("session-cards/progress-card-store.worker"),
    sessionSharingStore: runtimeProcessEntrypoint("config/sessions/session-sharing-store.worker"),
    sessionForkDomain: runtimeProcessEntrypoint("config/sessions/session-fork-domain.worker"),
    sessionGoalOperations: runtimeProcessEntrypoint("config/sessions/goals-operations.worker"),
    sessionLifecyclePlanningDomain: runtimeProcessEntrypoint(
      "config/sessions/session-lifecycle-projection.worker",
    ),
    sessionMessageRewriteDomain: runtimeProcessEntrypoint(
      "config/sessions/session-message-rewrite.worker",
    ),
    sessionDiskBudget: runtimeProcessEntrypoint("config/sessions/disk-budget.worker"),
    contextEngineTurnOutbox: runtimeProcessEntrypoint(
      "agents/harness/context-engine-turn-outbox.worker",
    ),
    sqliteStore: runtimeProcessEntrypoint("infra/sqlite-store.worker"),
    sqliteWriterAdmission: runtimeProcessEntrypoint("infra/sqlite-writer-admission.worker"),
    agentSchemaInspection: runtimeProcessEntrypoint(
      "state/openclaw-agent-schema-inspection.worker",
    ),
    stateMigrationSnapshot: runtimeProcessEntrypoint("infra/state-migrations.snapshot.worker"),
    githubExec: runtimeProcessEntrypoint("agents/github-exec-launcher"),
    shellSnapshotEnvironment: runtimeProcessEntrypoint("agents/shell-snapshot-env.worker"),
    sqliteReadOnly: runtimeProcessEntrypoint("infra/sqlite-readonly-location.worker"),
    sqliteSnapshotStaging: runtimeProcessEntrypoint("infra/sqlite-snapshot-staging.worker"),
    sqliteReadOnlyNativeResource: runtimeProcessEntrypoint("infra/sqlite-readonly-native-resource"),
    sqliteSourceRevision: runtimeProcessEntrypoint("infra/sqlite-source-revision.worker"),
    sqliteIntegrity: runtimeProcessEntrypoint("infra/sqlite-integrity.worker"),
    sqliteCloseProbe: runtimeProcessEntrypoint("infra/bun-sqlite-close-probe.worker"),
    preparedModelCatalog: runtimeProcessEntrypoint("agents/prepared-model-catalog.worker"),
    providerPromptState: runtimeProcessEntrypoint("agents/run-shared/provider-prompt-state.worker"),
    retiredWorktreeCleanup: runtimeProcessEntrypoint(
      "agents/worktrees/retired-worktree-cleanup.worker",
    ),
    updateStateSizes: runtimeProcessEntrypoint("infra/update-state-sizes.entry"),
    updateRepair: runtimeProcessEntrypoint("infra/update-repair.worker"),
    immutableBuild: runtimeProcessEntrypoint("infra/update-immutable-build.worker"),
    updateCandidateState: runtimeProcessEntrypoint("infra/update-candidate-state.worker"),
    doctorLint: runtimeProcessEntrypoint("commands/doctor-lint.worker"),
    doctor: runtimeProcessEntrypoint("commands/doctor.worker"),
    databaseVerify: runtimeProcessEntrypoint("state/openclaw-database-verify.worker"),
    stateOwnership: runtimeProcessEntrypoint("state/openclaw-state-ownership.worker"),
    stateLeaseHeartbeat: runtimeProcessEntrypoint("state/openclaw-state-lease-heartbeat.worker"),
    gatewayStateOwnerHeartbeat: runtimeProcessEntrypoint(
      "infra/gateway-state-owner-heartbeat.worker",
    ),
    sessionTranscriptArchive: runtimeProcessEntrypoint(
      "config/sessions/session-accessor.sqlite-archive.worker",
    ),
    sessionTranscript: runtimeProcessEntrypoint("config/sessions/session-transcript.worker"),
    usageOverview: runtimeProcessEntrypoint("infra/session-cost-usage-overview-report.worker"),
    sessionManagerMetadata: runtimeProcessEntrypoint(
      "agents/sessions/session-manager-metadata.worker",
    ),
    sessionTranscriptProjectionPublication: runtimeProcessEntrypoint(
      "config/sessions/session-transcript-projection-publication.worker",
    ),
    sessionTranscriptActiveFactsBackfill: runtimeProcessEntrypoint(
      "config/sessions/session-transcript-active-facts-backfill.worker",
    ),
    sessionTranscriptReports: runtimeProcessEntrypoint(
      "config/sessions/session-accessor.sqlite-transcript-reports.worker",
    ),
    sessionTranscriptReconcile: runtimeProcessEntrypoint(
      "config/sessions/session-transcript-reconcile.worker",
    ),
    tailscaleRouteOwner: runtimeProcessEntrypoint("infra/tailscale-route-owner.worker"),
    serviceChildRelay: runtimeProcessEntrypoint("process/supervisor/service-child-relay"),
    terminalPty: runtimeProcessEntrypoint("process/terminal-pty-worker"),
    serviceChildGroupAnchor: runtimeProcessEntrypoint(
      "process/supervisor/service-child-group-anchor",
    ),
    serviceChildWindowsJobAnchor: runtimeProcessEntrypoint(
      "process/supervisor/service-child-windows-job-anchor",
    ),
    // Not a launcher: the daemon runtime probe requires this module inside candidate Bun
    // executables so they select the same SQLite library the Gateway will run with.
    bunSqliteLibrary: runtimeProcessEntrypoint("infra/bun-sqlite-library"),
  } as const;
}

// Plugin workers retain package-local paths while build tools share their target inventory.
function pluginRuntimeProcess<
  const Plugin extends string,
  const Owner extends string,
  const Worker extends string,
>(plugin: Plugin, owner: Owner, worker: Worker) {
  return {
    plugin,
    ownerSource: `extensions/${plugin}/${owner}.ts`,
    sourceWorkerName: worker,
    distWorkerPath: `extensions/${plugin}/${worker}.js`,
    package: { name: `@openclaw/${plugin}`, distWorkerPath: `${worker}.js` },
  } as const;
}

export const pluginRuntimeProcessManifest = {
  fileTransferDirFetch: {
    ...pluginRuntimeProcess(
      "file-transfer",
      "src/node-host/dir-fetch-archive",
      "src/node-host/dir-fetch-archive.worker",
    ),
    sourceWorkerName: "dir-fetch-archive.worker",
  },
  fileTransferDirList: {
    ...pluginRuntimeProcess(
      "file-transfer",
      "src/node-host/dir-list-worker-command",
      "src/node-host/dir-list.worker",
    ),
    sourceWorkerName: "dir-list.worker",
  },
  memorySearch: {
    ...pluginRuntimeProcess(
      "memory-core",
      "src/memory/manager-cpu-entrypoints",
      "src/memory/manager-search.worker",
    ),
    sourceWorkerName: "manager-search.worker",
    distWorkerPath: "extensions/memory-core/memory-search.worker.js",
  },
  memoryIndex: {
    ...pluginRuntimeProcess(
      "memory-core",
      "src/memory/manager-cpu-entrypoints",
      "src/memory/manager-index.worker",
    ),
    sourceWorkerName: "manager-index.worker",
    distWorkerPath: "extensions/memory-core/memory-index.worker.js",
  },
  memoryPublication: {
    ...pluginRuntimeProcess(
      "memory-core",
      "src/memory/manager-cpu-entrypoints",
      "src/memory/manager-publication.worker",
    ),
    sourceWorkerName: "manager-publication.worker",
    distWorkerPath: "extensions/memory-core/memory-publication.worker.js",
  },
  memoryStandingIntents: {
    ...pluginRuntimeProcess(
      "memory-core",
      "src/memory/manager-cpu-entrypoints",
      "src/standing-intents.worker",
    ),
    sourceWorkerName: "../standing-intents.worker",
    distWorkerPath: "extensions/memory-core/standing-intents.worker.js",
  },
  memoryEntryOrigins: {
    ...pluginRuntimeProcess(
      "memory-core",
      "src/memory/manager-cpu-entrypoints",
      "src/memory-entry-origins.worker",
    ),
    sourceWorkerName: "../memory-entry-origins.worker",
    distWorkerPath: "extensions/memory-core/memory-entry-origins.worker.js",
  },
} as const;

export function createPluginRuntimeProcessEntrypoint<
  Name extends keyof typeof pluginRuntimeProcessManifest,
>(name: Name, currentModuleUrl: string) {
  return { ...pluginRuntimeProcessManifest[name], currentModuleUrl };
}

export const runtimeProcessHelperManifest = {
  "github-exec-launcher": { source: "src/agents/github-exec-launcher.ts", sealed: false },
  "service-child-relay": { source: "src/process/supervisor/service-child-relay.ts", sealed: true },
  "service-child-group-anchor": {
    source: "src/process/supervisor/service-child-group-anchor.ts",
    sealed: true,
  },
} as const;

// Each sealed bootstrap selects only the sibling entries it owns.
export const runtimeProcessSealedManifest = {
  serviceChildRelay: {
    ownerSource: "src/process/supervisor/service-child-relay.ts",
    entries: [
      ["serviceChildRelay", "service-child-relay"],
      ["serviceChildGroupAnchor", "service-child-group-anchor"],
    ],
  },
} as const satisfies Record<
  string,
  {
    ownerSource: string;
    entries: readonly (readonly [
      keyof ReturnType<typeof createRuntimeProcessEntrypoints>,
      (
        | keyof typeof runtimeProcessHelperManifest
        | keyof ReturnType<typeof createRuntimeProcessEntrypoints>
      ),
    ])[];
  }
>;

/** Source-only build workers are declared without entering the packaged runtime graph. */
export const runtimeProcessToolingEntrypoints = {
  kyselyTypes: "scripts/generate-kysely-types.mts",
  npmPackageLock: "scripts/generate-npm-package-lock.worker.mts",
  testSelectorSourceScan: "scripts/lib/test-selector-source-facts.worker.mts",
} as const;

export function resolveRuntimeToolingEntrypointUrl(
  name: keyof typeof runtimeProcessToolingEntrypoints,
): URL {
  return new URL(`../../${runtimeProcessToolingEntrypoints[name]}`, import.meta.url);
}

// These programs belong to the selected external installation, not the running image.
export const runtimeProcessExternalPackageEntrypoints = {
  sourceCli: "src/entry.ts",
  sourceUiBuild: "scripts/ui.js",
  sourcePluginMetadata: "scripts/copy-bundled-plugin-metadata.mjs",
  sourceRunner: "scripts/run-node.mjs",
  cliLauncher: "openclaw.mjs",
  gatewayIndex: "dist/index.js",
  gatewayIndexModule: "dist/index.mjs",
  gatewayEntry: "dist/entry.js",
  gatewayEntryModule: "dist/entry.mjs",
  preinstall: "scripts/preinstall-package-manager-warning.mjs",
  postinstall: "scripts/postinstall-bundled-plugins.mjs",
  fsSafePrebuild: "scripts/lib/fs-safe-prebuild.mjs",
} as const;

// Keep installed CLI recovery compatible with the supported historical entry order.
export const runtimeProcessGatewayEntrypointNames = [
  "gatewayIndex",
  "gatewayIndexModule",
  "gatewayEntry",
  "gatewayEntryModule",
] as const satisfies readonly (keyof typeof runtimeProcessExternalPackageEntrypoints)[];

const standaloneModulePaths = [
  "../runtime-process-scripts.generated.mjs",
  "../openclaw.mjs",
  "../node-compile-cache.mjs",
  "../runtime-process-bootstrap.generated.mjs",
  "tooling/managed-memory-launcher.js",
  "tooling/managed-windows-job-launcher.js",
] as const;

/** The selected artifact is a projection of declarations, never filename discovery. */
export function createStandaloneRuntimeProcessEntrypoints(
  currentModuleUrl: string,
  pluginDirectories: readonly string[],
) {
  const plugins = Object.entries(pluginRuntimeProcessManifest).filter(([, entry]) =>
    pluginDirectories.includes(entry.plugin),
  );
  const deploy = Object.keys(runtimeProcessHelperManifest);
  return {
    ...createRuntimeProcessEntrypoints(currentModuleUrl),
    // Namespace projections share a packaged path; root descriptors retain their full types.
    ...Object.fromEntries<{ distWorkerPath: string }>([
      ...plugins.map(([name, entry]) => [`plugin:${name}`, entry] as const),
      ...deploy.map((key) => [`deploy:${key}`, { distWorkerPath: `worker/${key}.mjs` }] as const),
      ...standaloneModulePaths.map((id) => [`module:${id}`, { distWorkerPath: id }] as const),
    ]),
  };
}

// Script assets execute in their destination runtime rather than a worker thread.
export const runtimeProcessScriptEntrypoints = {
  bunSqliteLibraryProbe: {
    buildSource: "src/infra/bun-sqlite-library-probe.entry.ts",
    sourceModule: "src/infra/bun-sqlite-library-probe.generated.ts",
    sourceBinding: "BUN_SQLITE_LIBRARY_PROBE_SOURCE",
    kind: "file",
    fileName: "bun-sqlite-library-probe.mjs",
    materialize: true,
  },
  packageCliNodeProbe: {
    buildSource: "scripts/lib/package-cli-node-probe.entry.mjs",
    sourceModule: "scripts/lib/package-cli-node-probe.generated.mjs",
    sourceBinding: "PACKAGE_CLI_NODE_PROBE_SOURCE",
    kind: "file",
    fileName: "package-cli-node-probe.mjs",
    materialize: true,
  },
  fsSafeNpmCliPreload: {
    buildSource: "scripts/lib/fs-safe-npm-cli-preload.entry.mjs",
    sourceModule: "scripts/lib/fs-safe-npm-cli-preload.generated.mjs",
    sourceBinding: "FS_SAFE_NPM_CLI_PRELOAD_DATA_URL",
    kind: "data-url",
  },
  nodeRuntimeProbe: {
    buildSource: "src/infra/node-runtime-probe.entry.ts",
    sourceModule: "src/infra/node-runtime-probe.generated.mjs",
    sourceBinding: "NODE_RUNTIME_PROBE_SOURCE",
    kind: "file",
    fileName: "node-runtime-probe.mjs",
    materialize: true,
  },
  daemonRuntimeProbe: {
    buildSource: "src/infra/daemon-runtime-probe.entry.ts",
    sourceModule: "src/infra/daemon-runtime-probe.generated.mjs",
    sourceBinding: "DAEMON_RUNTIME_PROBE_SOURCE",
    kind: "file",
    fileName: "daemon-runtime-probe.mjs",
    materialize: true,
    runtimeEntrypoint: "daemonRuntimeProbe",
  },
  updateStateSizes: {
    sourceModule: "src/infra/update-state-sizes.generated.mjs",
    sourceBinding: "UPDATE_STATE_SIZES_SOURCE",
    kind: "file",
    fileName: "update-state-sizes.mjs",
    materialize: true,
    runtimeEntrypoint: "updateStateSizes",
  },
  managedUpdateHandoff: {
    sourceModule: "src/infra/update-managed-service-handoff.ts",
    sourceBinding: "HANDOFF_SCRIPT",
    kind: "file",
    fileName: "handoff.cjs",
  },
} as const;
