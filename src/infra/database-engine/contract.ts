import type { DatabaseSync } from "node:sqlite";
import type { Kysely } from "kysely";
import type { EngineConnection, SqlConnection } from "../sql-connection.js";
import type { FullTextCapability, TextIndex, TextIndexDefinition } from "./text-contract.js";
import type { DatabaseEngineId, DatabaseEngineInput } from "./types.js";
import type { VectorCapability, VectorIndex } from "./vector-contract.js";

export type { EngineConnection } from "../sql-connection.js";

/** @experimental Existing admitted native handle or admitted worker-store descriptor. */
export type SearchStore = EngineConnection | { databasePath: string; input?: DatabaseEngineInput };
/** @experimental Feature-owned declarations of the existing derived indexes. */
export type SearchSchema = {
  text?: Record<string, TextIndexDefinition>;
  vector?: Record<string, Omit<VectorIndex, "store">>;
  /** Selected by the memory owner only for the explicit provider: "none" setting. */
  mode?: "keyword-only";
};
/** @experimental Null means unavailable; diagnostics name the required next step. */
export type StoreSearchCapabilities = {
  fullText: FullTextCapability | null;
  vector: VectorCapability | null;
  text: Record<string, TextIndex>;
  vectors: Record<string, VectorIndex>;
  diagnostics: readonly string[];
};

type DatabaseErrorKind = "constraint" | "busy" | "connection-lost" | "outcome-unknown" | "other";
export type StoreSchema = {
  id: string;
  version: number;
  sqlite: string;
  search?: SearchSchema;
  /** Persisted, owner-registered derived search definitions. */
  searchExtensions?: Record<string, SearchSchema>;
};
export type AdmittedStore = {
  anchor: DatabaseSync;
  schema: StoreSchema;
  input: DatabaseEngineInput;
  openSqlite: () => void;
};
type TransactionRecipes<Connection extends SqlConnection> = {
  write<T>(connection: Connection, operation: () => T): T;
  read<T>(connection: Connection, operation: () => T): T;
};
export interface DatabaseEngineAdapter<Connection extends SqlConnection = SqlConnection> {
  id: DatabaseEngineId;
  openConnection(store: AdmittedStore): Connection;
  kysely(connection: Connection): Kysely<unknown>;
  transactions: TransactionRecipes<Connection>;
  capabilities: { fullText: "fts5" | null; vector: "sqlite-vec" | null };
  /** @experimental Bind engine search operations to an already admitted store. */
  search?: (store: SearchStore, schema: SearchSchema) => StoreSearchCapabilities;
  schema: {
    bootstrap(store: AdmittedStore, connection: Connection): void;
    migrate(store: AdmittedStore, from: number, connection: Connection): void;
  };
  classifyError(error: unknown): DatabaseErrorKind;
}
