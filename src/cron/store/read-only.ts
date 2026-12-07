import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { inspectCronRowsForDoctor } from "../../commands/doctor/cron/store-inventory.js";
import {
  openNodeSqliteDatabase,
  resolveImmutableSqliteFileUri,
  resolveReadOnlyShmSqliteFileUri,
} from "../../infra/node-sqlite.js";
import { canAccess } from "../../infra/path-existence.js";
import type { PluginDoctorCronJob } from "../../plugins/doctor-contract-module.js";
import { isArtifactPreservingStateRead } from "../../state/openclaw-state-db-readonly.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { cronRunRecordToRunLogEntry } from "../run-history-detail.js";
import { loadCronStoreFromDatabase } from "./load.kernel.js";
import { resolveCronStoreKeyAsync } from "./paths.js";
import {
  readCronRunHistoryCandidatesInDatabase,
  readCronRunHistoryRecordsInDatabase,
  type CronRunHistoryCandidates,
} from "./run-history-read.js";
import type { CronRunRecord } from "./run-history.types.js";
import type { LoadedCronStore } from "./types.js";

export type CronRunHistorySelector = { runId?: string; runAtMs?: number };
export type CronRunHistoryBinding = {
  binding: string;
  sessionKey: string;
  sessionId: string;
  agentId?: string;
};

/**
 * Doctor and backup reads must not leave WAL/SHM files beside a stopped Gateway's database.
 * A live index is read without writing it; a fully checkpointed file is read as immutable.
 */
async function resolveArtifactPreservingLocation(location: string): Promise<string> {
  if (await canAccess(`${location}-shm`)) {
    return resolveReadOnlyShmSqliteFileUri(location);
  }
  if (!(await canAccess(`${location}-wal`))) {
    return resolveImmutableSqliteFileUri(location);
  }
  // An orphaned log needs recovery, which rebuilds the index beside it.
  return location;
}

/** Reads cron rows on the caller's thread; undefined when shared state does not exist yet. */
async function readCronStateDatabase<T>(
  env: NodeJS.ProcessEnv,
  read: (db: DatabaseSync) => T,
  options: { preserveArtifacts?: boolean; schema?: boolean } = {},
): Promise<T | undefined> {
  const location = resolveOpenClawStateSqlitePath(env);
  if (!(await canAccess(location))) {
    return undefined;
  }
  const assertSchema = options.schema
    ? (await import("../../state/openclaw-state-db-read-connection.js")).assertStateReadSchema
    : undefined;
  const source =
    options.preserveArtifacts || isArtifactPreservingStateRead()
      ? await resolveArtifactPreservingLocation(location)
      : location;
  const db = openNodeSqliteDatabase(source, { readOnly: true });
  try {
    assertSchema?.(db, location);
    return read(db);
  } finally {
    db.close();
  }
}

function emptyLoadedCronStore(): LoadedCronStore {
  return {
    store: { version: 1, jobs: [] },
    configJobs: [],
    configJobIndexes: [],
    configJobRuntimeEntries: [],
    invalidConfigRows: [],
  };
}

/** Loads cron jobs from existing state without creating or migrating it. */
export async function loadCronJobsStoreWithConfigJobsReadOnly(
  storePath: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<LoadedCronStore> {
  const context = captureOpenClawStateWorkerContext({ env });
  const storeKey = await resolveCronStoreKeyAsync(storePath, env, context);
  return loadCronJobsStoreWithConfigJobsReadOnlyByKey(storeKey, env);
}

/** Reads a captured opaque partition without applying public pathname selection again. */
export async function loadCronJobsStoreWithConfigJobsReadOnlyByKey(
  storeKey: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<LoadedCronStore> {
  return (
    (await readCronStateDatabase(env, (db) =>
      tableExists(db, "cron_jobs") ? loadCronStoreFromDatabase(db, storeKey) : undefined,
    )) ?? emptyLoadedCronStore()
  );
}

/** Doctor inventory includes raw definitions in every persisted partition. */
export async function inspectCronJobsReadOnly(
  env: NodeJS.ProcessEnv,
): Promise<PluginDoctorCronJob[]> {
  return (
    (await readCronStateDatabase(env, inspectCronRowsForDoctor, { preserveArtifacts: true })) ?? []
  );
}

export async function readCronRunHistoryCandidates(
  storeKey: string,
  jobId?: string,
  query?: string,
  jobNameById?: Record<string, string>,
): Promise<CronRunHistoryCandidates> {
  return (
    (await readCronStateDatabase(
      process.env,
      (db) => readCronRunHistoryCandidatesInDatabase(db, storeKey, jobId, query, jobNameById),
      { schema: true },
    )) ?? { records: [] }
  );
}

export async function readCronRunHistoryRecords(
  storeKey: string,
  taskIds: string[],
  view?: "full" | "summary",
): Promise<CronRunRecord[]> {
  if (taskIds.length === 0) {
    return [];
  }
  return (
    (await readCronStateDatabase(
      process.env,
      (db) =>
        readCronRunHistoryRecordsInDatabase(
          db,
          storeKey,
          taskIds,
          view === "summary" ? "summary" : "full",
        ),
      { schema: true },
    )) ?? []
  );
}

export async function readCronRunHistoryBinding(
  storeKey: string,
  jobId: string,
  transcript: CronRunHistorySelector,
): Promise<CronRunHistoryBinding | undefined> {
  return await readCronStateDatabase(
    process.env,
    (db) =>
      selectTranscriptBinding(
        readCronRunHistoryCandidatesInDatabase(db, storeKey, jobId).records,
        storeKey,
        transcript,
      ),
    { schema: true },
  );
}

function selectTranscriptBinding(
  records: CronRunRecord[],
  storeKey: string,
  selector: CronRunHistorySelector,
): CronRunHistoryBinding | undefined {
  let selected:
    | { record: CronRunRecord; entry: NonNullable<ReturnType<typeof cronRunRecordToRunLogEntry>> }
    | undefined;
  for (const record of records) {
    const entry = cronRunRecordToRunLogEntry(record);
    if (
      !entry ||
      (selector.runId && entry.runId !== selector.runId) ||
      (selector.runAtMs !== undefined && entry.runAtMs !== selector.runAtMs)
    ) {
      continue;
    }
    // A matching row without transcript identity still makes the selector ambiguous.
    if (selected) {
      return undefined;
    }
    selected = { record, entry };
  }
  if (!selected) {
    return undefined;
  }
  const { record, entry } = selected;
  if (!entry.sessionKey || !entry.sessionId) {
    return undefined;
  }
  return {
    // Keep cursor identity bytes stable, including both internal and public run IDs.
    binding: createHash("sha256")
      .update(
        JSON.stringify([
          storeKey,
          record.id,
          record.runId,
          entry.jobId,
          entry.runId,
          entry.runAtMs,
          entry.sessionKey,
          entry.sessionId,
          record.agentId,
        ]),
      )
      .digest("base64url"),
    sessionKey: entry.sessionKey,
    sessionId: entry.sessionId,
    agentId: record.agentId,
  };
}
