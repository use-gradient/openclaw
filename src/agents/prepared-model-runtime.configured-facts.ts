import type { OpenClawConfig } from "../config/types.openclaw.js";
import { buildConfiguredModelCatalog } from "./model-selection-shared.js";
import type { PreparedModelRuntimePluginGeneration } from "./prepared-model-runtime.types.js";
import { buildInlineProviderModels } from "./run-shared/model.inline-provider.js";

export function prepareConfiguredModelFacts(
  config: OpenClawConfig,
  pluginMetadataSnapshot: PreparedModelRuntimePluginGeneration["pluginMetadataSnapshot"],
): Pick<PreparedModelRuntimePluginGeneration, "inlineProviderModels" | "configuredCatalogEntries"> {
  return {
    inlineProviderModels: buildInlineProviderModels(config.models?.providers ?? {}, {
      providerMetadataOwners: pluginMetadataSnapshot.owners,
    }),
    configuredCatalogEntries: buildConfiguredModelCatalog({
      cfg: config,
      manifestPlugins: pluginMetadataSnapshot,
    }),
  };
}
