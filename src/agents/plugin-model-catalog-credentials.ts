import { stat } from "node:fs/promises";
import { ignoreMissingPath } from "../infra/errno.js";
import { resolveIdentityPathViaExistingAncestor } from "../infra/path-existence.js";
import { removePluginModelCatalogCredentialsFromAgentDatabase } from "./plugin-model-catalog.js";

export type PluginModelCatalogCredentialCandidate = {
  agentId: string;
  databasePath: string;
};

/** Auth removal precedes this cleanup; later catalog saves revalidate the removed auth. */
export async function removePersistedPluginModelCatalogCredentials(params: {
  candidates: readonly PluginModelCatalogCredentialCandidate[];
  credentials: ReadonlySet<string>;
}): Promise<void> {
  if (params.candidates.length === 0 || params.credentials.size === 0) {
    return;
  }
  for (const { agentId, databasePath } of params.candidates) {
    const path = await resolveIdentityPathViaExistingAncestor(databasePath);
    if (!(await stat(path).catch(ignoreMissingPath))) {
      continue;
    }
    removePluginModelCatalogCredentialsFromAgentDatabase(
      { agentId, path, env: process.env },
      params.credentials,
    );
  }
}
