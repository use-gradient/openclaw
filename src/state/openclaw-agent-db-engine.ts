import type { DatabaseSync } from "node:sqlite";
import type { StoreSchema } from "../infra/database-engine/contract.js";
import { openEngineStore } from "../infra/database-engine/open.js";
import { captureSqliteSchemaFacts } from "../infra/sqlite-schema-admission.js";
import { getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "./openclaw-agent-db-contract.js";
import { agentTranscriptSearchSchema } from "./openclaw-agent-search-schema.js";

export const agentEngineSchema: StoreSchema = {
  id: "agent",
  version: OPENCLAW_AGENT_SCHEMA_VERSION,
  sqlite: "",
  search: agentTranscriptSearchSchema,
};

/** The existing agent owner retains the anchor and all execution/close custody. */
export function openAgentEngineStore(
  anchor: DatabaseSync,
  agentId: string | undefined,
  _pathname: string,
  existingOnly = false,
) {
  if (agentId === undefined && !existingOnly) {
    throw new Error("Creating an agent database requires an agent owner");
  }
  const inspectSqlite = () => {
    const facts = getAdmittedSqliteSchemaFacts(anchor) ?? captureSqliteSchemaFacts(anchor);
    return {
      hasEngineAnchor: facts.tables.has("openclaw_engine_anchor"),
      hasExistingData: [...facts.tables, ...facts.views, ...facts.triggers.keys()].some(
        (name) => name !== "openclaw_engine_anchor" && !name.startsWith("sqlite_"),
      ),
    };
  };
  return openEngineStore({
    anchor,
    schema: agentEngineSchema,
    prepareAnchor: () => {},
    openSqlite: () => {},
    inspectSqlite,
  });
}
