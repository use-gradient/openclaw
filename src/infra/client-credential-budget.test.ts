import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { runClientCredentialOperationAsync } from "./client-credential-async.js";
import { writeClientCredentialReceipt } from "./client-credential-readiness.js";
import { emptyClientCredentialReceipt } from "./client-credential-receipt.js";
import { openClientCredentialCustody } from "./client-credential-store.js";
import {
  generateStoredDeviceIdentity,
  storedDeviceIdentityToRow,
} from "./device-identity-material.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
const statementKinds: [RegExp, string][] = [
  [/^pragma journal_mode$/, "journal"],
  [/^pragma locking_mode=exclusive$/, "custody"],
  [/^begin immediate$/, "writeBegin"],
  [/^begin$/, "readBegin"],
  [/^(commit|rollback)\b/, "transactionEnd"],
  [/pragma_user_version/, "receiptAndVersion"],
  [/^pragma user_version$/, "coldVersion"],
  [/^pragma schema_version$/, "schemaVersion"],
  [/pragma (integrity_check|foreign_key_check)/, "integrity"],
  [/^select \* from "device_identities"/, "identityRead"],
  [/^insert into "device_identities"/, "identityInsert"],
  [/^insert into "client_credential_migration"/, "receiptWrite"],
  [/^select \* from "client_credential_migration"/, "receiptRead"],
  [/sqlite_schema|pragma table_list|pragma_table|pragma_index|pragma_foreign_key/, "catalog"],
];

it("admits the six-call census identity workload once and bounds its database work", async () => {
  const root = dirs.make("credential-budget-");
  const env = { HOME: root, OPENCLAW_STATE_DIR: root };
  {
    using seed = openClientCredentialCustody(env, { createIfMissing: true, migration: true })!;
    writeClientCredentialReceipt(seed.database, emptyClientCredentialReceipt(), "complete");
  }
  // Observe native execution; never capture bindings or credential contents.
  const statements: string[] = [];
  const record = (db: DatabaseSync, sql: string) => {
    if (db.location()?.endsWith(path.join("client", "credentials.sqlite"))) {
      statements.push(sql);
    }
  };
  const { exec, prepare } = DatabaseSync.prototype;
  DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string) {
    record(this, sql);
    return Reflect.apply(exec, this, [sql]);
  };
  DatabaseSync.prototype.prepare = function (this: DatabaseSync, ...args) {
    const statement = Reflect.apply(prepare, this, args);
    for (const method of ["get", "all", "run", "iterate"] as const) {
      const original = statement[method] as (...values: unknown[]) => unknown;
      Object.assign(statement, {
        [method]: (...values: unknown[]) => {
          record(this, args[0]);
          return Reflect.apply(original, statement, values);
        },
      });
    }
    return statement;
  } as typeof prepare;
  const identity = storedDeviceIdentityToRow("primary", generateStoredDeviceIdentity(123), 456);
  const read = { kind: "identity.read", identity_key: "node" } as const;
  const create = { kind: "identity.create", identity } as const;
  try {
    for (const operation of [read, create, create, read, create, create]) {
      const result = await runClientCredentialOperationAsync(env, operation);
      expect(result).toEqual({
        kind: "identity",
        identity: operation === read ? null : identity,
      });
    }
  } finally {
    DatabaseSync.prototype.exec = exec;
    DatabaseSync.prototype.prepare = prepare;
  }
  const counts: Record<string, number> = {};
  for (const statement of statements) {
    const sql = statement.trim().toLowerCase();
    const kind = statementKinds.find(([pattern]) => pattern.test(sql))?.[1] ?? "unexpected";
    counts[kind] = (counts[kind] ?? 0) + 1;
  }
  expect.soft(counts).toEqual({
    journal: 6,
    custody: 4,
    writeBegin: 4,
    readBegin: 2,
    transactionEnd: 6,
    receiptAndVersion: 6,
    coldVersion: 1,
    schemaVersion: 1,
    integrity: 2,
    catalog: 5,
    identityRead: 6,
    identityInsert: 1,
    receiptWrite: 1,
  });
});
