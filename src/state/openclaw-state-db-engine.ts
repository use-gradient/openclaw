import type { StoreSchema } from "../infra/database-engine/contract.js";
import type { openEngineStore } from "../infra/database-engine/open.js";
import { captureSqliteSchemaFacts } from "../infra/sqlite-schema-admission.js";
import { getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "./openclaw-state-db-contract.js";

export function inspectStateSqlite(db: Parameters<typeof openEngineStore>[0]["anchor"]) {
  // Dynamic authorizers cannot reuse admitted facts; capture through their current policy.
  const facts = getAdmittedSqliteSchemaFacts(db) ?? captureSqliteSchemaFacts(db);
  return {
    hasEngineAnchor: facts.tables.has("openclaw_engine_anchor"),
    hasExistingData: [...facts.tables, ...facts.views, ...facts.triggers.keys()].some(
      (name) => name !== "openclaw_engine_anchor" && !name.startsWith("sqlite_"),
    ),
  };
}

export const stateEngineSchema: StoreSchema = {
  id: "state",
  version: OPENCLAW_STATE_SCHEMA_VERSION,
  sqlite: "",
};
