import type { DatabaseSync } from "node:sqlite";
import {
  getSqliteDatabaseAdmission,
  publishSqliteDatabaseAdmission,
  type SqliteDatabaseFactKey,
} from "../sqlite-database-admission.js";
import { databaseEngineAdapters } from "./adapters.js";
import type { EngineConnection, StoreSchema } from "./contract.js";
import { observeConnection } from "./observation.js";
import type { DatabaseEngineInput } from "./types.js";

type EngineAdmission = { engine: "sqlite" };
const admissionKey: SqliteDatabaseFactKey<EngineAdmission> = {
  name: "database.engine",
};

export function readEngineAnchor(
  db: DatabaseSync,
  projection: "schema" | "identity" = "identity",
  requireTable = false,
) {
  try {
    return projection === "schema"
      ? [db.prepare("SELECT schema FROM openclaw_engine_anchor LIMIT 1").get()]
      : db.prepare("SELECT store_id, engine, schema FROM openclaw_engine_anchor").all();
  } catch (error) {
    if (
      requireTable ||
      !(error instanceof Error) ||
      error.message !== "no such table: openclaw_engine_anchor"
    ) {
      throw error;
    }
    return undefined;
  }
}

/** Anchors are left behind by external-engine stores, which this build cannot open. */
function refuseExternalEngineAnchor(db: DatabaseSync, schema: StoreSchema): void {
  const rows = readEngineAnchor(db, "schema");
  if (rows) {
    throw new Error(
      `The ${schema.id} store lives in an external database schema ${String(rows[0]?.schema ?? "unknown")}; this build only supports SQLite. Restore a SQLite backup.`,
    );
  }
}

/** Reuses the physical SQLite admission exchange across worker handles and idle reopen. */
export function openEngineStore(ref: {
  anchor: DatabaseSync;
  schema: StoreSchema;
  input?: DatabaseEngineInput;
  openSqlite: () => void;
  prepareAnchor: () => void;
  inspectSqlite: () => { hasExistingData: boolean; hasEngineAnchor: boolean };
}): EngineConnection {
  const { anchor, schema } = ref;
  observeConnection(anchor);
  const known = getSqliteDatabaseAdmission(anchor, admissionKey);
  if (!known && ref.inspectSqlite().hasEngineAnchor) {
    refuseExternalEngineAnchor(anchor, schema);
  }
  ref.prepareAnchor();
  databaseEngineAdapters.sqlite.schema.bootstrap({ ...ref, input: ref.input }, anchor);
  publishSqliteDatabaseAdmission(anchor, admissionKey, { engine: "sqlite" });
  return databaseEngineAdapters.sqlite.openConnection({ ...ref, input: ref.input });
}
