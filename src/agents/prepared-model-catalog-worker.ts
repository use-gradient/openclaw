/** Runs complete model-catalog discovery for one prepared agent generation, in-process. */
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { copyConfigResolutionFacts } from "../config/resolution-facts.js";
import { projectConfigOntoRuntimeSourceSnapshot } from "../config/runtime-source-projection.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { materializeErrorStack } from "../infra/error-graph-internal.js";
import type { Model } from "../llm/types.js";
import {
  captureRemoteModelCatalogSnapshot,
  withRemoteModelCatalogSnapshot,
} from "../model-catalog/remote-overlay.js";
import { normalizePluginsConfig } from "../plugins/config-state.js";
import { isManifestPluginAvailableForControlPlane } from "../plugins/manifest-contract-eligibility.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { planRuntimePluginDiscovery } from "../plugins/provider-discovery.js";
import { captureProviderSyntheticAuthFacts } from "../plugins/provider-runtime.js";
import {
  restorePreparedSyntheticAuthFacts,
  type PreparedSyntheticAuthFacts,
} from "../plugins/provider-synthetic-auth.js";
import { manifestPluginResolvesRuntimeModelCatalogAugment } from "../plugins/providers.js";
import { getPluginRegistryInspectionResources } from "../plugins/registry-inspection-resources.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { withPluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import {
  listManifestSyntheticAuthProviderRefs,
  resolveRuntimeSyntheticAuthProviderRefs,
} from "../plugins/synthetic-auth.runtime.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { getActiveSkillEnvKeysCore } from "../skills/runtime/env-overrides.js";
import {
  resolveAgentCredentialMapFromStore,
  resolveUsableAgentCredentialModes,
} from "./agent-auth-credentials.js";
import { resolveAmbientAgentCredentialsForDiscovery } from "./agent-auth-discovery.js";
import {
  registerResolvedAgentDir,
  resolveRegisteredAgentIdForDir,
  unregisterResolvedAgentDir,
} from "./agent-dir-registry.js";
import { cloneAuthProfileStore } from "./auth-profiles/clone.js";
import { hasUsableOAuthCredential } from "./auth-profiles/credential-state.js";
import { overlayExternalAuthProfiles } from "./auth-profiles/external-auth-runtime.js";
import { listExternalCliSyncProviderIds } from "./auth-profiles/external-cli-sync.js";
import { mergeRuntimeExternalProfileReferences } from "./auth-profiles/runtime-external-profile-references.js";
import { loadAuthProfileStoreForCatalogAsync } from "./auth-profiles/store-runtime.js";
import { preserveResolvedSecretBackedCredentials } from "./auth-profiles/store.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import {
  prepareModelCatalogAuthLabels,
  type ModelCatalogAuthLabels,
} from "./model-catalog-auth-labels.js";
import { parseModelCatalogJson } from "./model-catalog-json.js";
import { PREPARED_MODEL_CATALOG_WORKER_TIMEOUT_MS } from "./model-catalog-timeouts.js";
import type { ModelCatalogSnapshot } from "./model-catalog.types.js";
import { listCatalogOAuthRuntimeOwners } from "./models-config.providers.catalog-context.js";
import { resolveImplicitProviderDiscoveryScope } from "./models-config.providers.discovery-scope.js";
import { prepareImplicitProviderStaticCatalog } from "./models-config.providers.implicit.js";
import { createProviderAuthResolver } from "./models-config.providers.secrets.js";
import { preparePluginModelCatalogSave } from "./plugin-model-catalog-save.js";
import type { PersistedPluginModelCatalog } from "./plugin-model-catalog.kernel.js";
import {
  setPreparedModelFullCatalogAuth,
  type PreparedModelRuntimeAuth,
  type PreparedModelRuntimeAuthScope,
} from "./prepared-model-runtime-auth.js";
import type {
  PreparedModelRuntimeAgentFacts,
  PreparedModelRuntimeCatalogFacts,
} from "./prepared-model-runtime.catalog-contract.js";
import { PreparedModelRuntimePublicationSupersededError } from "./prepared-model-runtime.errors.js";
import { markPreparedModelCatalogFull } from "./prepared-model-runtime.full-catalog.js";
import { registerPreparedModelRuntimeClose } from "./prepared-model-runtime.lifecycle.js";
import {
  ownPreparedPluginGeneration,
  retainPreparedPluginRegistry,
} from "./prepared-model-runtime.plugin-lifetime.js";
import { PreparedModelRuntimeBuildResources } from "./prepared-model-runtime.resources.js";
import {
  listRegistrySyntheticAuthProviderRefs,
  scopeSyntheticAuthProviderRefs,
} from "./prepared-model-runtime.synthetic-auth.js";
import type {
  PreparedModelRuntimeInput,
  PreparedModelRuntimePluginGeneration,
} from "./prepared-model-runtime.types.js";
import type { AuthStorageData } from "./sessions/auth-storage.js";

/** Kept for src/gateway/server/process-vitals.ts; catalog discovery no longer owns workers. */
export function getPreparedModelCatalogWorkerPoolSnapshot() {
  return {
    maxWorkers: 0,
    workers: 0,
    workersCreated: 0,
    activeTasks: 0,
    pendingTasks: 0,
    workerFailures: 0,
  };
}

type CatalogCommand =
  | Readonly<{ kind: "catalog"; providerIds?: readonly string[]; refresh?: boolean }>
  | Readonly<{
      kind: "auth-refresh";
      profileIds?: readonly string[];
      providerIds: readonly string[];
    }>;

type CatalogOutcome = Readonly<
  PreparedModelRuntimeAuth & { credentials: Readonly<AuthStorageData> } & (
      | {
          kind: "catalog";
          snapshot: ModelCatalogSnapshot;
          runtimeModels: Map<string, Model[]>;
          providerExpiries: Map<string, number>;
          /** Planned generated catalogs; loadCatalog persists them after discovery. */
          pluginCatalogs: readonly PersistedPluginModelCatalog[];
          configuredRuntimeModels: PreparedModelRuntimeCatalogFacts["configuredRuntimeModels"];
          providerAuthLabels: ModelCatalogAuthLabels;
        }
      | { kind: "auth-refresh" }
    )
>;

type CatalogInput = PreparedModelRuntimeInput & { env: NodeJS.ProcessEnv };

type CatalogGeneration = {
  pluginGeneration: Omit<
    PreparedModelRuntimePluginGeneration,
    "inlineProviderModels" | "configuredCatalogEntries"
  > & { pluginRegistry: PluginRegistry };
  pluginIds: ReadonlySet<string>;
  plannedPluginIds: ReadonlySet<string>;
  staticProviderIds: ReadonlySet<string>;
  release: () => void | Promise<void>;
};

type CatalogContext = Readonly<{
  input: CatalogInput;
  /** Authored config paired with input.config for secret-reference resolution. */
  sourceConfigForSecrets: OpenClawConfig;
  /** Agent-local auth captured by the prepared generation. */
  authStore: AuthProfileStore;
  providerIds: readonly string[];
  catalogFacts: Pick<
    PreparedModelRuntimeAgentFacts,
    "configuredModelRefs" | "configuredRuntimeModels"
  >;
  metadata: PluginMetadataSnapshot;
  remoteCatalog: PreparedModelRuntimePluginGeneration["remoteCatalog"];
  preferBuiltPluginArtifacts: boolean;
}>;

/** Catalog discovery owns a request-local config so closed auth facts never reach the Gateway's. */
function createCatalogInput(agentFacts: PreparedModelRuntimeAgentFacts): CatalogInput {
  const source = agentFacts.input;
  const env = { ...agentFacts.env };
  if (source.allowGatewaySubagentBinding === true && source.env === undefined) {
    // Skill overrides belong to a turn, not the Gateway's pinned catalog environment.
    for (const key of getActiveSkillEnvKeysCore()) {
      delete env[key];
    }
  }
  const config = { ...source.config };
  copyConfigResolutionFacts(source.config, config);
  return {
    ...(source.agentId ? { agentId: source.agentId } : {}),
    agentDir: source.agentDir,
    ...(source.inheritedAuthDir ? { inheritedAuthDir: source.inheritedAuthDir } : {}),
    ...(source.workspaceDir ? { workspaceDir: source.workspaceDir } : {}),
    ...(source.readOnly ? { readOnly: true } : {}),
    env,
    ...(source.allowGatewaySubagentBinding ? { allowGatewaySubagentBinding: true } : {}),
    config,
  };
}

async function prepareCatalogGeneration(
  context: CatalogContext,
  previous?: CatalogGeneration,
  pluginIds?: readonly string[],
): Promise<CatalogGeneration> {
  const { input, metadata } = context;
  // An empty eligible set stays empty instead of reopening unscoped plugin discovery.
  const normalizedConfig = normalizePluginsConfig(input.config.plugins);
  const basePluginIds =
    pluginIds ??
    (previous && [...previous.pluginIds]) ??
    metadata.plugins
      .filter(
        (plugin) =>
          manifestPluginResolvesRuntimeModelCatalogAugment(plugin) &&
          isManifestPluginAvailableForControlPlane({
            snapshot: metadata,
            plugin,
            config: input.config,
            normalizedConfig,
            env: input.env,
          }),
      )
      .map((plugin) => plugin.id)
      .toSorted((left, right) => left.localeCompare(right));
  await using resources = new PreparedModelRuntimeBuildResources(retainPreparedPluginRegistry);
  const pluginRegistry = await resources.load(
    {
      ...input,
      metadataSnapshot: metadata,
      preferBuiltPluginArtifacts: context.preferBuiltPluginArtifacts,
      basePluginIds,
      reusableRegistry: previous?.pluginGeneration.pluginRegistry,
      purpose: "model-catalog",
    },
    () => {},
  );
  const pluginGeneration = Object.freeze({
    // Configured model facts arrive with each request; only discovery state is retained here.
    ...previous?.pluginGeneration,
    remoteCatalog: context.remoteCatalog,
    pluginMetadataSnapshot: metadata,
    pluginRegistry,
    preparedStaticProviderCatalog: undefined,
    preferBuiltPluginArtifacts: context.preferBuiltPluginArtifacts,
  });
  return {
    pluginGeneration,
    pluginIds: new Set([...basePluginIds, ...pluginRegistry.plugins.map((plugin) => plugin.id)]),
    // Scope growth preserves admission facts.
    plannedPluginIds: previous && pluginIds ? previous.plannedPluginIds : new Set(),
    staticProviderIds: previous?.staticProviderIds ?? new Set(),
    release: ownPreparedPluginGeneration(pluginGeneration).retain(),
  };
}

/**
 * One full or auth-refresh request against the retained catalog generation. The caller serializes
 * requests: they share the restored synthetic auth facts and the retained generation.
 */
async function runCatalogRequest(
  context: CatalogContext,
  command: CatalogCommand,
  syntheticAuth: PreparedSyntheticAuthFacts,
  retained: { generation?: CatalogGeneration },
  assertCurrent: () => void,
): Promise<CatalogOutcome> {
  const { input } = context;
  const directoryOwner = input.agentId
    ? { agentId: input.agentId, agentDir: input.agentDir, env: input.env }
    : undefined;
  let registeredDirectoryOwner = false;
  let attempted: CatalogGeneration | undefined;
  let acquiredGeneration: CatalogGeneration | undefined;
  try {
    if (directoryOwner) {
      registeredDirectoryOwner = registerResolvedAgentDir(directoryOwner);
      if (
        resolveRegisteredAgentIdForDir(directoryOwner.agentDir, directoryOwner.env) !==
        normalizeAgentId(directoryOwner.agentId)
      ) {
        throw new Error(`Conflicting registered agent owners for ${directoryOwner.agentDir}`);
      }
    }
    // Discovery reads only these captured facts; a missing fact never starts external work.
    restorePreparedSyntheticAuthFacts(syntheticAuth, [
      { config: input.config, env: input.env, workspaceDir: input.workspaceDir },
      { config: input.config, workspaceDir: input.workspaceDir },
    ]);
    const prepared = retained.generation ?? (attempted = await prepareCatalogGeneration(context));
    const pluginGenerationScope = {
      metadataSnapshot: prepared.pluginGeneration.pluginMetadataSnapshot,
      pluginRegistry: prepared.pluginGeneration.pluginRegistry,
    };
    const resolveSyntheticCredentials = (providerIds: readonly string[]) =>
      withPluginRuntimeGenerationScope(pluginGenerationScope, () =>
        resolveAmbientAgentCredentialsForDiscovery({
          config: input.config,
          env: input.env,
          authoritativeSyntheticAuthProviderRefs:
            pluginGenerationScope.metadataSnapshot.owners.cliBackends.keys(),
          syntheticAuthProviderRefs: scopeSyntheticAuthProviderRefs(
            [
              ...new Set([
                ...listManifestSyntheticAuthProviderRefs(
                  pluginGenerationScope.metadataSnapshot.index,
                ),
                ...resolveRuntimeSyntheticAuthProviderRefs(),
                ...syntheticAuth.map(({ providerRef }) => providerRef),
              ]),
            ],
            providerIds,
          ),
          ...(input.workspaceDir ? { workspaceDir: input.workspaceDir } : {}),
        }),
      );
    if (command.kind === "auth-refresh") {
      assertCurrent();
    }
    // Full discovery is one point-in-time operation: refresh first, then let every provider hook
    // and the returned availability projection consume the same exact store.
    const { agentDir, inheritedAuthDir, config, env } = input;
    const authRefreshProfileIds = command.kind === "auth-refresh" ? command.profileIds : undefined;
    const authRefreshProviderIds = command.providerIds ?? listExternalCliSyncProviderIds();
    const { store, displayPath } = await loadAuthProfileStoreForCatalogAsync(agentDir, {
      allowKeychainPrompt: false,
      ...(inheritedAuthDir ? { inheritedAuthDir } : {}),
    });
    const durable = preserveResolvedSecretBackedCredentials({
      next: store,
      existing: context.authStore,
    });
    const persistedProfileIds = new Set(context.authStore.runtimePersistedProfileIds ?? []);
    const externalProfileIds = new Set(context.authStore.runtimeExternalProfileIds ?? []);
    for (const [profileId, credential] of Object.entries(context.authStore.profiles)) {
      if (
        !persistedProfileIds.has(profileId) &&
        !externalProfileIds.has(profileId) &&
        durable.profiles[profileId] === undefined
      ) {
        durable.profiles[profileId] = credential;
      }
    }
    const refreshedStore = mergeRuntimeExternalProfileReferences({
      next: durable,
      existing: context.authStore,
    });
    const authStore = withPluginRuntimeGenerationScope(pluginGenerationScope, () =>
      overlayExternalAuthProfiles(refreshedStore, {
        config,
        env,
        ...(authRefreshProviderIds ? { externalCliProviderIds: authRefreshProviderIds } : {}),
        ...(authRefreshProfileIds ? { externalCliProfileIds: authRefreshProfileIds } : {}),
      }),
    );
    const credentials = {
      ...resolveSyntheticCredentials(command.providerIds ?? context.providerIds),
      ...resolveAgentCredentialMapFromStore(authStore, { config }),
    };
    if (command.kind === "auth-refresh") {
      if (attempted) {
        retained.generation = attempted;
        attempted = undefined;
      }
      return {
        kind: "auth-refresh",
        authStore,
        credentials,
        authModes: resolveUsableAgentCredentialModes(credentials),
      };
    }
    const { prepareAgentCatalogSource } =
      await import("./prepared-model-runtime.scoped-catalog.js");
    const { collectPreparedModelRuntimeProviderIds } =
      await import("./prepared-model-runtime.configured.js");
    const { prepareFullCatalogFacts } = await import("./prepared-model-runtime.full-catalog.js");
    const { AuthStorage } = await import("./sessions/auth-storage.core.js");
    const startupProviderIds = new Set(context.providerIds.map(normalizeProviderId));
    const credentialIds =
      command.providerIds || config.models?.mode === "replace"
        ? Object.keys(credentials)
        : collectPreparedModelRuntimeProviderIds(config, credentials, true, []);
    const discoveryIds = [...context.providerIds, ...credentialIds, ...(command.providerIds ?? [])];
    const selectedIds = new Set(command.providerIds ?? discoveryIds);
    const exactAgentFacts = {
      ...context.catalogFacts,
      input,
      env,
      templateAuthStorage: AuthStorage.inMemory(credentials),
      credentials,
      providerIds: [...selectedIds].toSorted((left, right) => left.localeCompare(right)),
    };
    const { pluginMetadataSnapshot } = prepared.pluginGeneration;
    const discoveryScope = resolveImplicitProviderDiscoveryScope({
      config,
      env,
      workspaceDir: input.workspaceDir,
      pluginMetadataSnapshot,
      providerDiscoveryProviderIds: discoveryIds,
    });
    // Unknown credential providers are not plugin owners. Keep planning coverage bounded
    // by this metadata generation, independently of which owners require runtime loading.
    const discoveryPluginIds = [...(discoveryScope?.keys() ?? [])].filter((id) =>
      pluginMetadataSnapshot.byPluginId.has(id),
    );
    // A lightweight catalog entry covers listing, not renewal of its selected account.
    const mayNeedOAuthOwner =
      context.sourceConfigForSecrets.models?.mode !== "replace" &&
      Object.values(authStore.profiles).some(
        (profile) =>
          profile.type === "oauth" && !profile.oauthRef && !hasUsableOAuthCredential(profile),
      );
    const ownedProviderIds = new Set(
      discoveryPluginIds.flatMap((id) => discoveryScope?.get(id) ?? []),
    );
    const { plannedPluginIds, pluginIds: registeredPluginIds } = prepared;
    const retainedProviders = prepared.pluginGeneration.preparedStaticProviderCatalog?.providers;
    const coveredRefs = prepared.staticProviderIds;
    const uncoveredOAuthScope =
      mayNeedOAuthOwner &&
      exactAgentFacts.providerIds
        .map(normalizeProviderId)
        .some((ref) => ownedProviderIds.has(ref) && !coveredRefs.has(ref));
    const needsPlan =
      uncoveredOAuthScope || discoveryPluginIds.some((id) => !plannedPluginIds.has(id));
    const discoveryPlan = !needsPlan
      ? undefined
      : await withPluginRuntimeGenerationScope(pluginGenerationScope, () =>
          planRuntimePluginDiscovery({
            config,
            env,
            workspaceDir: input.workspaceDir,
            pluginMetadataSnapshot,
            onlyPluginIds: discoveryPluginIds,
          }),
        );
    const runtimePluginIds =
      discoveryPlan?.kind === "runtime" ? [...(discoveryPlan.pluginIds ?? discoveryPluginIds)] : [];
    if (mayNeedOAuthOwner && discoveryScope) {
      const oauthOwners = await withPluginRuntimeGenerationScope(pluginGenerationScope, () =>
        listCatalogOAuthRuntimeOwners({
          providers: discoveryPlan?.providers ?? retainedProviders ?? [],
          providerIds: exactAgentFacts.providerIds,
          discoveryScope,
          registered: registeredPluginIds,
          config: context.sourceConfigForSecrets,
          manifests: pluginMetadataSnapshot.byPluginId,
          authStore,
          resolveProviderAuth: createProviderAuthResolver(
            env,
            authStore,
            config,
            context.sourceConfigForSecrets,
            input.workspaceDir,
          ),
        }),
      );
      runtimePluginIds.push(...oauthOwners);
    }
    let catalogGeneration = prepared.pluginGeneration;
    // Grow only for newly required owners; retain registrations and recorded load failures.
    if (runtimePluginIds.some((id) => !registeredPluginIds.has(id))) {
      acquiredGeneration = await prepareCatalogGeneration(
        context,
        prepared,
        [...new Set([...registeredPluginIds, ...runtimePluginIds])].toSorted(),
      );
      catalogGeneration = acquiredGeneration.pluginGeneration;
      pluginGenerationScope.pluginRegistry = catalogGeneration.pluginRegistry;
    }
    const staticOwner = acquiredGeneration ?? prepared;
    assertCurrent();
    const staticProviderIds = new Set([
      ...staticOwner.staticProviderIds,
      ...exactAgentFacts.providerIds
        .map(normalizeProviderId)
        .filter((id) => ownedProviderIds.has(id)),
    ]);
    // Unknown credential identities cannot add static hooks. Retain only requested refs
    // with a plugin owner, including aliases and sibling providers of the same owner.
    if (
      !catalogGeneration.preparedStaticProviderCatalog ||
      staticProviderIds.size > staticOwner.staticProviderIds.size
    ) {
      staticOwner.pluginGeneration = Object.freeze({
        ...catalogGeneration,
        preparedStaticProviderCatalog: await withPluginRuntimeGenerationScope(
          pluginGenerationScope,
          () =>
            prepareImplicitProviderStaticCatalog({
              config,
              env,
              workspaceDir: input.workspaceDir,
              pluginMetadataSnapshot,
              providerDiscoveryProviderIds: [...staticProviderIds],
            }),
        ),
      });
      staticOwner.staticProviderIds = staticProviderIds;
    }
    catalogGeneration = staticOwner.pluginGeneration;
    const source = await prepareAgentCatalogSource(
      exactAgentFacts,
      catalogGeneration,
      "live",
      false,
      {
        authStore,
        refresh: command.refresh,
        providerDiscoveryProviderIds: command.providerIds,
        providerDiscoveryTimeoutMs: PREPARED_MODEL_CATALOG_WORKER_TIMEOUT_MS,
      },
    );
    const facts = await prepareFullCatalogFacts(
      exactAgentFacts,
      catalogGeneration,
      "live",
      source,
      {
        includeNative: false,
        providerIds: command.providerIds,
      },
    );
    // Full discovery can publish routes absent from startup config. Pair those exact rows with
    // provider-owned synthetic auth before the catalog and auth modes are published.
    const catalogCredentials = {
      ...resolveSyntheticCredentials(
        [...facts.modelCatalog.entries, ...facts.modelCatalog.routeVariants]
          .map((entry) => entry.provider)
          .filter(
            (provider) =>
              !command.providerIds || command.providerIds.includes(normalizeProviderId(provider)),
          )
          .filter((provider) => !startupProviderIds.has(normalizeProviderId(provider))),
      ),
      ...credentials,
    };
    const runtimeModels = new Map<string, Model[]>();
    for (const model of facts.catalogModels) {
      const provider = normalizeProviderId(model.provider);
      const models = runtimeModels.get(provider) ?? [];
      models.push(model);
      runtimeModels.set(provider, models);
    }
    // Saved catalogs seed the template registry. Every provider this plan saves publishes its
    // live rows, so an accepted empty listing withdraws the saved ones.
    const plannedProviders = source.pluginCatalogs.flatMap(({ contents }) => {
      // A merge with no discoveries reuses the stored catalog, including accepted JSONC.
      // SAFETY: provider keys are read from the same catalog input as the model registry.
      const catalog = parseModelCatalogJson(contents, true) as { providers?: object };
      return Object.keys(catalog.providers ?? {});
    });
    for (const provider of [
      ...(facts.modelCatalog.providerOutcomes ?? []).map((outcome) => outcome.provider),
      ...plannedProviders,
    ].map(normalizeProviderId)) {
      if (!runtimeModels.has(provider)) {
        runtimeModels.set(provider, []);
      }
    }
    const authLabelProviders = [
      ...exactAgentFacts.providerIds,
      ...Object.keys(catalogCredentials),
      ...Object.keys(config.models?.providers ?? {}),
      ...facts.modelCatalog.entries.map((entry) => entry.provider),
      ...facts.modelCatalog.routeVariants.map((entry) => entry.provider),
      ...(facts.modelCatalog.staticEntries ?? []).map((entry) => entry.provider),
      ...Object.values(authStore.profiles).map((profile) => profile.provider),
    ];
    const result: CatalogOutcome = {
      kind: "catalog",
      snapshot: facts.modelCatalog,
      runtimeModels,
      providerExpiries: source.providerExpiries ?? new Map(),
      pluginCatalogs: source.pluginCatalogs,
      configuredRuntimeModels: facts.configuredRuntimeModels,
      credentials: catalogCredentials,
      providerAuthLabels:
        authLabelProviders.length === 0
          ? new Map()
          : withPluginRuntimeGenerationScope(pluginGenerationScope, () =>
              prepareModelCatalogAuthLabels({
                config,
                agentDir,
                authStorePath: displayPath,
                workspaceDir: input.workspaceDir,
                env,
                store: authStore,
                providers: authLabelProviders,
              }),
            ),
      authStore,
      authModes: resolveUsableAgentCredentialModes(catalogCredentials),
    };
    if (acquiredGeneration) {
      const successor = getPluginRegistryInspectionResources(
        acquiredGeneration.pluginGeneration.pluginRegistry,
      );
      if (!successor) {
        throw new Error("Catalog scope growth has no inspection resource owner");
      }
      successor.adoptRetainedRegistrations(prepared.pluginGeneration.pluginRegistry);
      const releasePrevious = prepared.release;
      Object.assign(prepared, acquiredGeneration);
      acquiredGeneration = undefined;
      await releasePrevious();
    }
    if (discoveryPlan) {
      // Publish only after successful discovery/adoption; failed expansion must not
      // make the predecessor skip admission on the next request.
      prepared.plannedPluginIds = new Set([...prepared.plannedPluginIds, ...discoveryPluginIds]);
    }
    if (attempted) {
      // Retain a new generation only after a request succeeded with it.
      retained.generation = attempted;
      attempted = undefined;
    }
    return result;
  } finally {
    try {
      await acquiredGeneration?.release();
    } finally {
      try {
        await attempted?.release();
      } finally {
        if (directoryOwner && registeredDirectoryOwner) {
          unregisterResolvedAgentDir(directoryOwner);
        }
      }
    }
  }
}

/** Module-level so pending plugin cleanup never retains a retired owner's closure scope. */
function warnRetirementFailure(error: unknown): void {
  process.emitWarning(`Prepared model catalog failed to retire: ${String(error)}`);
}

type PreparedModelCatalogWorker = Readonly<{
  loadAuth: (
    scope: PreparedModelRuntimeAuthScope,
  ) => Promise<PreparedModelRuntimeAuth & { credentials: Readonly<AuthStorageData> }>;
  loadCatalog: (
    providerIds?: readonly string[],
    refresh?: boolean,
  ) => Promise<
    Pick<PreparedModelRuntimeCatalogFacts, "modelCatalog" | "configuredRuntimeModels"> & {
      runtimeModels: Map<string, Model[]>;
      providerExpiries: Map<string, number>;
    }
  >;
}>;

/**
 * Discovery is lazy: the first request prepares the catalog generation, later requests reuse it,
 * and concurrent requests run one at a time against it.
 */
export function createPreparedModelCatalogWorker(params: {
  agentFacts: PreparedModelRuntimeAgentFacts;
  pluginMetadataSnapshot: PluginMetadataSnapshot;
  preferBuiltPluginArtifacts?: boolean;
  isCurrent: () => boolean;
  retirementSignal: AbortSignal;
  pluginRegistry?: PluginRegistry;
}): PreparedModelCatalogWorker {
  const input = createCatalogInput(params.agentFacts);
  const context: CatalogContext = {
    input,
    sourceConfigForSecrets: projectConfigOntoRuntimeSourceSnapshot(params.agentFacts.input.config),
    authStore: cloneAuthProfileStore(params.agentFacts.authStore),
    providerIds: [...params.agentFacts.providerIds],
    catalogFacts: {
      configuredModelRefs: params.agentFacts.configuredModelRefs,
      configuredRuntimeModels: params.agentFacts.configuredRuntimeModels,
    },
    metadata: params.pluginMetadataSnapshot,
    remoteCatalog: captureRemoteModelCatalogSnapshot(),
    preferBuiltPluginArtifacts: params.preferBuiltPluginArtifacts === true,
  };
  const superseded = () =>
    new PreparedModelRuntimePublicationSupersededError(
      `prepared model runtime catalog generation was superseded for ${input.agentDir}`,
    );
  const retained: { generation?: CatalogGeneration } = {};
  let queue: Promise<unknown> = Promise.resolve();
  let stoppedError: Error | undefined;
  let observingRetirement = false;
  let releaseProcessLifetime: (() => void) | undefined;
  let pendingAuth:
    | { key: string; promise: ReturnType<PreparedModelCatalogWorker["loadAuth"]> }
    | undefined;
  const captures = new Set<AbortController>();
  const assertCurrent = () => {
    if (stoppedError) {
      throw stoppedError;
    }
    if (!params.isCurrent()) {
      throw superseded();
    }
  };
  const stop = (error: Error): Promise<void> => {
    materializeErrorStack(error);
    stoppedError ??= error;
    params.retirementSignal.removeEventListener("abort", retire);
    for (const controller of captures) {
      controller.abort(stoppedError);
    }
    // Admitted requests finish (or fail their currency checks) before their generation retires.
    // Plugin cleanup can settle later; it must not keep this retired owner reachable meanwhile.
    return queue.then(async () => {
      const generation = retained.generation;
      retained.generation = undefined;
      releaseProcessLifetime?.();
      releaseProcessLifetime = undefined;
      return generation?.release();
    });
  };
  const retire = () => {
    // Finish synchronous owner fencing before aborting probes.
    queueMicrotask(() => {
      void stop(superseded()).catch(warnRetirementFailure);
    });
  };
  const request = async (command: CatalogCommand): Promise<CatalogOutcome> => {
    assertCurrent();
    releaseProcessLifetime ??= registerPreparedModelRuntimeClose(stop);
    if (!observingRetirement) {
      observingRetirement = true;
      params.retirementSignal.addEventListener("abort", retire, { once: true });
      if (params.retirementSignal.aborted) {
        retire();
      }
    }
    // Probe synthetic auth against the prepared runtime registry; discovery reads only these facts.
    const providerScope = [...context.providerIds, ...(command.providerIds ?? [])];
    const manifestRefs = listManifestSyntheticAuthProviderRefs(context.metadata.index);
    const controller = new AbortController();
    captures.add(controller);
    let syntheticAuth: PreparedSyntheticAuthFacts;
    try {
      syntheticAuth = await withPluginRuntimeGenerationScope(
        { metadataSnapshot: context.metadata, pluginRegistry: params.pluginRegistry },
        () =>
          captureProviderSyntheticAuthFacts({
            config: params.agentFacts.input.config,
            env: input.env,
            workspaceDir: input.workspaceDir,
            providerRefs:
              command.kind === "catalog" && !command.providerIds
                ? [
                    ...manifestRefs,
                    // Full discovery also runs credential-only providers, whose runtime hooks can
                    // answer for refs no manifest declares (such as the provider's own id).
                    ...listRegistrySyntheticAuthProviderRefs(params.pluginRegistry),
                    ...context.providerIds,
                  ]
                : [
                    ...providerScope,
                    ...scopeSyntheticAuthProviderRefs(manifestRefs, providerScope),
                  ],
            signal: controller.signal,
          }),
      );
    } finally {
      captures.delete(controller);
    }
    controller.signal.throwIfAborted();
    // Discovery sees only its explicit inputs: long-lived resources it creates (timers, sockets,
    // caches) must not capture the caller's prepared-runtime scopes and retain old generations.
    const run = queue.then(() =>
      runInDetachedAsyncContext(() => {
        assertCurrent();
        return withRemoteModelCatalogSnapshot(context.remoteCatalog, () =>
          runCatalogRequest(context, command, syntheticAuth, retained, assertCurrent),
        );
      }),
    );
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    const outcome = await run;
    assertCurrent();
    return outcome;
  };

  return {
    loadCatalog: async (providerIds, refresh) => {
      const { input: source, env } = params.agentFacts;
      const saveCatalogs = source.readOnly
        ? undefined
        : await preparePluginModelCatalogSave(source.agentDir, env);
      const outcome = await request({ kind: "catalog", providerIds, refresh });
      if (outcome.kind !== "catalog") {
        throw new Error("prepared model catalog returned an auth refresh result");
      }
      if (saveCatalogs) {
        await saveCatalogs(outcome.pluginCatalogs);
        assertCurrent();
      }
      const modelCatalog = markPreparedModelCatalogFull(outcome.snapshot);
      setPreparedModelFullCatalogAuth(modelCatalog, {
        authStore: outcome.authStore,
        authModes: outcome.authModes,
        credentials: outcome.credentials,
        providerAuthLabels: outcome.providerAuthLabels,
      });
      return {
        modelCatalog,
        configuredRuntimeModels: outcome.configuredRuntimeModels,
        runtimeModels: outcome.runtimeModels,
        providerExpiries: outcome.providerExpiries,
      };
    },
    loadAuth: async ({ providerIds, profileIds }) => {
      const normalizedProviderIds = [...new Set(providerIds)].toSorted((left, right) =>
        left.localeCompare(right),
      );
      const normalizedProfileIds =
        profileIds && [...new Set(profileIds)].toSorted((left, right) => left.localeCompare(right));
      const key = JSON.stringify([normalizedProviderIds, normalizedProfileIds]);
      if (pendingAuth?.key === key) {
        return pendingAuth.promise;
      }
      const promise = request({
        kind: "auth-refresh",
        providerIds: normalizedProviderIds,
        ...(normalizedProfileIds ? { profileIds: normalizedProfileIds } : {}),
      })
        .then((outcome) => {
          if (outcome.kind !== "auth-refresh") {
            throw new Error("prepared model auth refresh returned a catalog result");
          }
          return {
            authStore: outcome.authStore,
            authModes: outcome.authModes,
            credentials: outcome.credentials,
          };
        })
        .finally(() => {
          if (pendingAuth?.promise === promise) {
            pendingAuth = undefined;
          }
        });
      pendingAuth = { key, promise };
      return promise;
    },
  };
}
