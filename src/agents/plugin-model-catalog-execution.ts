import { withFreshOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly-open.js";
import {
  resolveAuthProfileDatabaseOwnerId,
  resolveAuthProfileDatabasePath,
} from "./auth-profiles/sqlite.js";
import type { PersistedPluginModelCatalog } from "./plugin-model-catalog-read.types.js";
import {
  PLUGIN_MODEL_CATALOG_CACHE_SCOPE,
  readPluginModelCatalogEntries,
} from "./plugin-model-catalog.kernel.js";

/** Reads the saved generated catalogs without creating, migrating, or writing the agent store. */
export async function loadPersistedPluginModelCatalogs(
  agentDir: string,
  pluginIds?: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<PersistedPluginModelCatalog[]> {
  if (pluginIds?.length === 0) {
    return [];
  }
  // A fresh read-only connection observes quarantine and schema damage on every read.
  const result = withFreshOpenClawAgentDatabaseReadOnly(
    ({ db }) => readPluginModelCatalogEntries(db, PLUGIN_MODEL_CATALOG_CACHE_SCOPE, pluginIds),
    {
      agentId: resolveAuthProfileDatabaseOwnerId(agentDir),
      path: resolveAuthProfileDatabasePath(agentDir),
      env,
    },
  );
  return result.found ? result.value : [];
}
