import type { Transferable } from "node:worker_threads";
import { SqliteWorkerError, type SqliteWorkerAdmissionRequest } from "./sqlite-worker-contract.js";
import { assertExistingDatabaseIdentity } from "./sqlite-worker-identity.js";
import {
  currentSqliteWorkerOperationAdmission as currentAdmission,
  resolveSqliteWorkerAdmissionHost,
  type SqliteWorkerOperationContext,
} from "./sqlite-worker-operation-settlement.js";

/** Cleanup borrows a physical database, independently of the actor's other clients. */
export function assertSqliteWorkerDatabaseIdentity(owner: SqliteWorkerOperationContext): void {
  const identity = owner.databaseIdentity;
  if (!identity) {
    return;
  }
  try {
    assertExistingDatabaseIdentity(identity.databasePath, identity.key, identity.birthtime);
  } catch (cause) {
    const refusal = new SqliteWorkerError(
      "SQLite cleanup database no longer matches its borrowed native owner",
      "closed",
    );
    refusal.cause = cause;
    owner.refusal = refusal;
    throw refusal;
  }
}

export function assertSqliteWorkerRequestCustody(owner: SqliteWorkerOperationContext): void {
  assertSqliteWorkerDatabaseIdentity(owner);
  owner.assertPhysicalSourceCurrent?.();
}

/** Single-process stores have no cross-thread revocation; kept for existing callers. */
export function assertSqliteWorkerRequestAuthority(_owner: SqliteWorkerOperationContext): void {}

/** Ask the operation owner for a native stage; decisions are synchronous in one process. */
export function requestSqliteWorkerOperationAdmission(
  request: SqliteWorkerAdmissionRequest,
  transferList: readonly Transferable[] = [],
): void {
  const scope = currentAdmission.getStore();
  if (!scope?.active) {
    throw new SqliteWorkerError("SQLite operation requires its retained admission", "unavailable");
  }
  if (scope.owner.sourceReservations) {
    throw new SqliteWorkerError("SQLite source reservations prohibit host admission", "closed");
  }
  assertSqliteWorkerRequestCustody(scope.owner);
  if (!resolveSqliteWorkerAdmissionHost(scope.owner).decide(request, transferList)) {
    const refusal = new SqliteWorkerError("SQLite transaction admission was refused", "closed");
    scope.owner.refusal = refusal;
    throw refusal;
  }
  assertSqliteWorkerRequestCustody(scope.owner);
  // A fresh live grant authorizes compensation after a previous stage was refused.
  delete scope.owner.refusal;
}
