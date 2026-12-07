import type { DatabaseEngineFamily, DatabaseEngineId } from "./types.js";
export type { DatabaseEngineId } from "./types.js";

// Keep schema validation independent of the complete, schema-inferred application config.
type DatabaseEngineConfig = {
  database?: {
    engine?: DatabaseEngineId;
    families?: Partial<
      Record<
        Exclude<DatabaseEngineFamily, "quarantine" | "managed-update" | "package-activation">,
        { engine: DatabaseEngineId }
      >
    >;
  };
};

export type DatabaseEngineStore = {
  id: DatabaseEngineFamily;
  label: string;
};

// Store families, including local safety journals, without loading plugin code.
const stores: readonly DatabaseEngineStore[] = [
  { id: "state", label: "Shared state" },
  { id: "agent", label: "Agent data" },
  { id: "workboard", label: "Workboard" },
  { id: "logbook", label: "Logbook" },
  { id: "team-reports", label: "Team Reports" },
  { id: "quarantine", label: "Database quarantine" },
  { id: "managed-update", label: "Managed update handoffs" },
  { id: "package-activation", label: "Package activation journal" },
];

export function listDatabaseEngineStores(): readonly DatabaseEngineStore[] {
  return stores;
}

export function selectDatabaseEngine(
  _store: Pick<DatabaseEngineStore, "id">,
  _config: DatabaseEngineConfig,
): DatabaseEngineId {
  return "sqlite";
}

export function resolveDatabaseFamilyEngines(
  _config: DatabaseEngineConfig,
): Record<DatabaseEngineFamily, DatabaseEngineId> {
  return {
    state: "sqlite",
    agent: "sqlite",
    workboard: "sqlite",
    logbook: "sqlite",
    "team-reports": "sqlite",
    quarantine: "sqlite",
    "managed-update": "sqlite",
    "package-activation": "sqlite",
  };
}
