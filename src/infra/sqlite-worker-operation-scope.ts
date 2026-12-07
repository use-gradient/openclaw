import { SqliteWorkerError } from "./sqlite-worker-contract.js";
import {
  currentSqliteWorkerOperationAdmission as currentAdmission,
  type SqliteWorkerOperationContext,
} from "./sqlite-worker-operation-settlement.js";
import { requestSqliteWorkerOperationAdmission } from "./sqlite-writer-admission-client.js";

/** Install the admission belonging to the store's currently executing operation. */
export function withSqliteWorkerOperationAdmission<T>(
  owner: SqliteWorkerOperationContext,
  operation: () => T,
): T {
  const scope = { owner, active: true };
  try {
    return currentAdmission.run(scope, operation);
  } finally {
    scope.active = false;
  }
}

/** Async factories and cleanup retain the same grant until their accepted work settles. */
export async function withSqliteWorkerOperationAdmissionAsync<T>(
  owner: SqliteWorkerOperationContext,
  operation: () => T | Promise<T>,
): Promise<T> {
  const scope = { owner, active: true };
  try {
    return await currentAdmission.run(scope, operation);
  } finally {
    scope.active = false;
  }
}

/** Schema work borrows the operation's admission when one is active. */
export function requestSqliteWorkerSchemaMaintenance(databasePath: string): boolean {
  if (!currentAdmission.getStore()) {
    return false;
  }
  requestSqliteWorkerOperationAdmission({
    stage: "prepare",
    facts: { kind: "schema-maintenance", databasePath },
  });
  return true;
}

/** Require owner-prepared data carried by this operation's command envelope. */
export function takeSqliteWorkerOperationAdmissionAttachment(): unknown {
  const scope = currentAdmission.getStore();
  if (!scope?.active) {
    throw new SqliteWorkerError("SQLite operation requires its retained admission", "unavailable");
  }
  if (!scope.owner.attachment) {
    throw new SqliteWorkerError("SQLite operation attachment is unavailable", "unavailable");
  }
  return scope.owner.attachment.value;
}
