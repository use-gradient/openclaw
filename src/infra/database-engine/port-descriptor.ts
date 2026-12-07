import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { PluginManifestRecord } from "../../plugins/manifest-registry.js";
import type { resolvePluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.js";

export class DatabasePortDataError extends Error {}

/** A store family's SQLite discovery and classification contract. */
export type DatabasePortProvider = {
  id: string;
  /** Resolve the selected installation before inspecting its store. */
  requiresPluginOwner?: true;
  resolveRoots(context: {
    config: OpenClawConfig;
    stateDir: string;
    env: NodeJS.ProcessEnv;
    plugins: Pick<ReturnType<typeof resolvePluginMetadataSnapshot>, "plugins">;
  }): readonly string[] | Promise<readonly string[]>;
  matchesSqlite(tables: ReadonlySet<string>): boolean;
};

export type DatabasePortPluginOwners = Record<
  string,
  Pick<PluginManifestRecord, "id" | "rootDir" | "source" | "origin">
>;
