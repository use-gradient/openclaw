import fs from "node:fs";
import { hasErrnoCode } from "../errno.js";
import { parseGatewayLockPayload } from "../gateway-lock-payload.js";
import { isGatewayStateOwnerDefinitelyStale } from "../gateway-state-owner-record.js";
import { captureGatewayStateOwner, resolveGatewayStateOwnerPath } from "../gateway-state-owner.js";
import { openNodeSqliteDatabase } from "../node-sqlite.js";
import { hasVerifiedLiveSqliteOwner } from "../sqlite-live-owner.js";
import {
  runSqliteReadOnlyOperation,
  withSqliteReadOnlyWorkerScope,
} from "../sqlite-readonly-worker.js";
import { prepareSqliteReadOnlyLocation } from "../sqlite-snapshot-source.js";
import { readDatabasePathIdentity } from "../sqlite-worker-identity.js";
import {
  createDatabaseStoreDiagnostic,
  type DatabaseStoreDiagnostic,
} from "./diagnostic-record.js";
import { inspectSqliteStoreImage } from "./sqlite-store-inspection.js";

export type { DatabaseStoreDiagnostic } from "./diagnostic-record.js";

export type DatabaseStoreInspection = Pick<
  DatabaseStoreDiagnostic,
  "family" | "path" | "configured"
> & {
  schemaVersion?: number | null;
  inspectionError?: "unreadable-root";
};

/**
 * A verified live WAL source is read in place by an isolated child: closing the
 * source there cannot release another owner's POSIX locks, and a WAL reader
 * never blocks the writer. Every other source, or any failure, keeps the copy.
 */
async function readLiveWalSource(input: DatabaseStoreInspection, result: DatabaseStoreDiagnostic) {
  try {
    if (!input.path || !hasVerifiedLiveSqliteOwner(input.path)) {
      return undefined;
    }
    const { key } = await readDatabasePathIdentity(input.path);
    return await withSqliteReadOnlyWorkerScope(() =>
      runSqliteReadOnlyOperation(
        input.path!,
        { type: "databaseStore.inspectLive", input: { diagnostic: result } },
        { source: "canonical", expectedIdentity: key, env: process.env },
      ),
    );
  } catch {
    return undefined;
  }
}

/** Operator-only, read-only inspection: a live WAL read in place, else one private SQLite snapshot. */
export async function inspectDatabaseStore(
  input: DatabaseStoreInspection,
): Promise<DatabaseStoreDiagnostic> {
  const result = createDatabaseStoreDiagnostic({
    family: input.family,
    path: input.path,
    configured: input.configured,
  });
  result.schema.versioning =
    input.schemaVersion === null
      ? "unversioned"
      : input.schemaVersion !== undefined
        ? "versioned"
        : "unknown";
  result.schema.expectedVersion = input.schemaVersion ?? null;
  result.legacyMigrations.state = input.configured.fixedLocal ? "none" : "unknown";
  if (input.inspectionError === "unreadable-root") {
    result.issues.push("The physical store root could not be read; its contents are unknown.");
    result.nextSteps.push("Check store path permissions, then rerun openclaw doctor.");
    return result;
  }
  let absent = !input.path;
  if (input.path) {
    try {
      fs.statSync(input.path);
    } catch (error) {
      if (hasErrnoCode(error, "ENOENT") || hasErrnoCode(error, "ENOTDIR")) {
        absent = true;
      } else {
        result.issues.push("The physical store path could not be inspected.");
        result.nextSteps.push("Check store path permissions, then rerun openclaw doctor.");
        return result;
      }
    }
  }
  if (absent || !input.path) {
    result.nextSteps.push(
      "Store is not present. Initialize it through its owning feature, then rerun openclaw doctor.",
    );
    return result;
  }
  try {
    try {
      const ownerPath = resolveGatewayStateOwnerPath(input.path);
      let recorded;
      try {
        recorded = parseGatewayLockPayload(fs.readFileSync(ownerPath, "utf8"));
        if (!recorded) {
          throw new Error("Invalid owner record");
        }
      } catch (error) {
        if (!hasErrnoCode(error, "ENOENT")) {
          throw error;
        }
      }
      result.custody = captureGatewayStateOwner(input.path)
        ? "live-owner"
        : input.family === "state" &&
            (!recorded || isGatewayStateOwnerDefinitelyStale(recorded, ownerPath))
          ? "none"
          : "unverifiable";
      if (recorded && result.custody === "unverifiable") {
        result.nextSteps.push(
          "Inspect the recorded store owner's custody before offline maintenance.",
        );
      }
    } catch {
      result.issues.push("Physical store custody could not be verified.");
      result.nextSteps.push("Check the Gateway owner and rerun openclaw doctor.");
    }
    const live = await readLiveWalSource(input, result);
    if (live) {
      Object.assign(result, live.diagnostic);
    } else {
      const prepared = await prepareSqliteReadOnlyLocation(input.path, {
        preserveSourceArtifacts: true,
      });
      try {
        using db = openNodeSqliteDatabase(prepared.location, { readOnly: true });
        inspectSqliteStoreImage(result, db, input.path);
      } finally {
        await prepared.cleanupAsync();
      }
    }
  } catch {
    result.issues.push("The physical store could not be inspected safely.");
    result.nextSteps.push(
      "Run openclaw doctor --fix with the matching version, or restore this store's verified backup.",
    );
  }
  if (result.schema.expectedVersion === null && result.schema.versioning !== "unversioned") {
    result.nextSteps.push(
      "The store owner did not provide an expected schema version; use the matching plugin or OpenClaw version for schema verification.",
    );
  }
  result.nextSteps = [...new Set(result.nextSteps)];
  return result;
}
