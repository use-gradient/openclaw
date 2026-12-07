import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
import { isPromiseLike } from "@openclaw/normalization-core/promise-like";

export function assertSyncTransactionResult(value: unknown): void {
  if (isPromiseLike(value)) {
    throw new Error(
      "SQLite write transactions must be synchronous; Promise returns are not supported.",
    );
  }
}

export interface SqlStatement {
  get(...parameters: SQLInputValue[]): Record<string, SQLOutputValue> | undefined;
  all(...parameters: SQLInputValue[]): Record<string, SQLOutputValue>[];
  iterate(...parameters: SQLInputValue[]): IterableIterator<Record<string, SQLOutputValue>>;
  run(...parameters: SQLInputValue[]): {
    changes: number | bigint;
    lastInsertRowid: number | bigint;
  };
  columns(): { name: string }[];
  setReadBigInts(enabled: boolean): void;
}

export interface SqlConnection {
  readonly isOpen: boolean;
  readonly isTransaction: boolean;
  prepare(sql: string): SqlStatement;
  exec(sql: string): void;
  close(): void;
}

const postgresConnectionBrand = Symbol.for("openclaw.postgres-sync-connection");

export type PostgresTransactionOptions = {
  withCommit?: (commit: () => void) => void;
  /** Schema migration and whole-store derived rebuilds use the maintenance budget. */
  maintenance?: boolean;
};

export interface PostgresSqlConnection extends SqlConnection {
  readonly anchor: DatabaseSync;
  readonly mutationRevision: number;
  readonly advisoryLockKey: bigint;
  releaseIdleTransport(): void;
  query: (
    sql: string,
    parameters?: readonly SQLInputValue[],
  ) => {
    rows: Record<string, SQLOutputValue>[];
    rowCount: number;
    columns: { name: string }[];
  };
  runTransaction<T>(
    operation: () => T,
    options?: PostgresTransactionOptions,
    ...modes: [readOnly?: boolean, reserved?: boolean]
  ): T;
}

/** SQLite is the only engine; the PostgreSQL connection shape survives only as a dead type. */
export type EngineConnection = DatabaseSync;

export function isPostgresSqlConnection(db: object): db is PostgresSqlConnection {
  return postgresConnectionBrand in db && db[postgresConnectionBrand] === true;
}

/** Publications and receipts key on the store's native handle. */
export function sqlPublicationAnchor(db: DatabaseSync): DatabaseSync {
  return db;
}
