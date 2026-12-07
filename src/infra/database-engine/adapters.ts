import type { DatabaseSync } from "node:sqlite";
import type { getNodeSqliteKysely } from "../kysely-sync.js";
import { runSqliteDeferredTransactionSync } from "../sqlite-transaction.js";
import type { DatabaseEngineAdapter } from "./contract.js";
import { observeConnection } from "./observation.js";
import type { DatabaseEngineInput } from "./types.js";

export { admitStoreSearch } from "./search-admission.js";

export const databaseEngineAdapters: {
  readonly sqlite: Pick<DatabaseEngineAdapter<DatabaseSync>, "openConnection"> & {
    schema: Pick<DatabaseEngineAdapter<DatabaseSync>["schema"], "bootstrap">;
  };
} = {
  sqlite: {
    openConnection: ({ anchor }) => observeConnection(anchor),
    schema: {
      // The store's existing SQLite schema/migration owner runs unchanged at open.
      bootstrap: (store) => store.openSqlite(),
    },
  },
};

/** SQLite worker envelopes run native statements directly. */
export function runEngineWorkerWrite<T>(
  _input: DatabaseEngineInput,
  operation: () => T,
  _transaction: (operation: () => T) => T,
): T {
  return operation();
}

export function runEngineStoreReadSnapshot<T>(
  db: Parameters<typeof getNodeSqliteKysely>[0],
  operation: () => T,
): T {
  return runSqliteDeferredTransactionSync(db, operation);
}

/** Dedicated streaming readers retain this snapshot until their last host acknowledgement. */
export function beginEngineStoreReadSnapshot(db: DatabaseSync): {
  close: () => void;
} {
  if (db.isTransaction) {
    throw new Error("Streaming read snapshot requires a dedicated connection");
  }
  // sqlite-allow-raw: The engine owns the explicit snapshot lifetime across asynchronous host ACKs.
  db.exec("BEGIN DEFERRED");
  return {
    close() {
      if (db.isTransaction) {
        // sqlite-allow-raw: A read snapshot never publishes writes.
        db.exec("ROLLBACK");
      }
    },
  };
}
