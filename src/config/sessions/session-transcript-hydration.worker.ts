import { expectDefined } from "@openclaw/normalization-core";
import type { WorkerTaskControl } from "@openclaw/worker-runtime/worker";
import { sql, type Expression } from "kysely";
import { beginEngineStoreReadSnapshot } from "../../infra/database-engine/adapters.js";
import { jsonArrayElements } from "../../infra/database-engine/json-values.js";
import { engineTextByteSliceSql } from "../../infra/database-engine/text-bytes.js";
import {
  iterateSqliteQuerySync,
  prepareSqliteQueryTakeFirstSync,
} from "../../infra/kysely-sync.js";
import { sqlitePrimaryResultCode } from "../../infra/sqlite-error-diagnostics.js";
import { SqliteJsonlReadBudgetExceededError } from "../../infra/sqlite-jsonl-budget-error.js";
import { assertSqliteJsonlReadBudget } from "../../infra/sqlite-jsonl-budget.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import { assertOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import { classifyOpenClawAgentDatabaseReadError } from "../../state/openclaw-agent-db-read-error.js";
import { openOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import { selectConversationRowsFromDatabase } from "./session-accessor.sqlite-conversation-read.js";
import {
  readSessionEntryRow,
  readSessionKeyBySessionIdInDatabase,
} from "./session-accessor.sqlite-entry-read.js";
import { prepareTranscriptEventReadQuery } from "./session-accessor.sqlite-read.js";
import { toDatabaseOptions } from "./session-accessor.sqlite-scope-helpers.js";
import { readTranscriptContextStateInTransaction } from "./session-accessor.sqlite-transcript-state.js";
import { iterateSessionColdRecords } from "./session-cold-storage-chunks.js";
import type { SessionCompactionPreparation } from "./session-history-read.types.js";
import { sessionHistoryCleanupError } from "./session-history-worker-errors.js";
import {
  createSessionTranscriptHydrationStream,
  SESSION_TRANSCRIPT_SLICE_BYTES as SLICE_BYTES,
  type SessionTranscriptHydrationConsumer,
} from "./session-transcript-hydration-stream.js";
import type { SessionTranscriptStreamedBoundedResult } from "./session-transcript-hydration.types.js";
import { SessionTranscriptStorageUnavailableError } from "./session-transcript-projection-error.js";
import { resolveSqliteSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import type {
  SessionHistoryWorkerInput,
  SessionTranscriptHydrationWorkerResult,
} from "./session-transcript-worker.types.js";
import {
  MAX_COMPRESSED_EVENT_BYTES,
  readTranscriptStorageEncoding,
  transcriptEventJsonSql,
} from "./transcript-payload.js";
export type { SessionTranscriptHydrationConsumer } from "./session-transcript-hydration-stream.js";

/** Read the compaction owner's session facts inside the transcript's own read snapshot. */
export function readSessionCompactionPreparation(
  database: Pick<OpenClawAgentDatabase, "agentId" | "db">,
  request: Pick<
    Extract<SessionHistoryWorkerInput, { kind: "transcript-hydration" }>,
    "database" | "resolvedScope" | "target"
  >,
): SessionCompactionPreparation {
  const requestedKey = request.target.sessionKey ?? "";
  const sessionKey =
    readSessionKeyBySessionIdInDatabase(database, request.resolvedScope.sessionId) ?? requestedKey;
  const sessionTarget = {
    agentId: request.resolvedScope.agentId,
    sessionId: request.resolvedScope.sessionId,
    sessionKey,
    storePath: request.database.path,
  };
  const entry = readSessionEntryRow(database, requestedKey)?.entry;
  const runtimeEntry =
    requestedKey === sessionKey ? entry : readSessionEntryRow(database, sessionKey)?.entry;
  const [primaryConversation] = selectConversationRowsFromDatabase(database, {
    primarySession: { sessionId: sessionTarget.sessionId, sessionKey: requestedKey },
  });
  return { sessionTarget, entry, runtimeEntry, primaryConversation };
}

/** One task owns its snapshot through every consumed frame and native cleanup. */
export async function streamSessionTranscriptHydration(
  request: Extract<SessionHistoryWorkerInput, { kind: "transcript-hydration" }>,
  consume: SessionTranscriptHydrationConsumer,
  control: WorkerTaskControl,
  select?: (
    database: Pick<OpenClawAgentDatabase, "agentId" | "db" | "path">,
  ) =>
    | Omit<SessionTranscriptStreamedBoundedResult, "kind" | "eventCount">
    | { sequences: number[] },
  maxMaterializedBytes?: number,
): Promise<Exclude<SessionTranscriptHydrationWorkerResult, { kind: "bounded" }>> {
  return await control.runNativeSection(async () => {
    const opened = openOpenClawAgentDatabaseReadOnly(toDatabaseOptions(request.resolvedScope));
    if (!opened.found) {
      throw new SessionTranscriptStorageUnavailableError(opened.reason);
    }
    const { database } = opened;
    let snapshot: ReturnType<typeof beginEngineStoreReadSnapshot> | undefined;
    let outcome:
      | { value: Exclude<SessionTranscriptHydrationWorkerResult, { kind: "bounded" }> }
      | { error: unknown };
    try {
      if (request.expectedIdentity) {
        assertOpenClawAgentDatabaseIdentity(database, request.expectedIdentity);
      }
      snapshot = beginEngineStoreReadSnapshot(database.db);
      const fence = resolveSqliteSessionTranscriptReadFence({ database, ...request.resolvedScope });
      const { version, coldArchive } = readTranscriptContextStateInTransaction(
        database,
        request.resolvedScope.sessionId,
      );
      const encoding = coldArchive ? "UTF-8" : readTranscriptStorageEncoding(database.db);
      const selected = select?.(database);
      const selectedSequences = selected ? new Set(selected.sequences) : undefined;
      let source = prepareTranscriptEventReadQuery(database, request.resolvedScope.sessionId, {
        ...request.target,
        beforeEventSeq: fence?.beforeRawSeq,
      });
      if (selected) {
        // One binding keeps complete compaction windows below the parameter limit.
        source = source.where(
          "seq",
          "in",
          /* kysely-allow-raw: selected numeric sequences are bound as JSON on both engines. */
          sql<number>`(SELECT CAST(value AS BIGINT) FROM ${jsonArrayElements(database.db, sql.val(JSON.stringify(selected.sequences)))})`,
        );
      }
      if (maxMaterializedBytes !== undefined) {
        if (coldArchive) {
          throw new SqliteJsonlReadBudgetExceededError(
            "Cold transcript preparation requires streamed host hydration",
          );
        }
        // Some consumers accumulate decoded rows: admit their exact cohort in this snapshot.
        assertSqliteJsonlReadBudget(
          database.db,
          source.select(["event_json", "event_utf8_bytes"]).as("events"),
          maxMaterializedBytes,
          "Compaction materialized preparation byte limit",
        );
      }
      const eventSlice = (offset: number | Expression<number>, length = SLICE_BYTES) =>
        engineTextByteSliceSql(database.db, transcriptEventJsonSql(database.db), offset, length);
      const rowQuery = source
        .select((eb) => [
          "seq",
          eb
            .case()
            .when(
              eb.and([
                eb("event_json", "is", null),
                eb("event_utf8_bytes", ">=", encoding === "UTF-8" ? SLICE_BYTES : SLICE_BYTES / 2),
              ]),
            )
            .then(null)
            .else(eventSlice(1))
            .end()
            .as("data"),
        ])
        .orderBy("seq", "asc");
      const readPart = prepareSqliteQueryTakeFirstSync<
        { seq: number; offset: number },
        { data: Uint8Array }
      >(database.db, (parameter) =>
        source.select(eventSlice(parameter((value) => value.offset)).as("data")).where(
          "seq",
          "=",
          parameter((value) => value.seq),
        ),
      );
      // Compressed records are bounded; identity TEXT must retain native slicing for giant imports.
      const readCompressed = prepareSqliteQueryTakeFirstSync<number, { data: Uint8Array }>(
        database.db,
        (parameter) =>
          source.select(eventSlice(1, MAX_COMPRESSED_EVENT_BYTES * 2).as("data")).where(
            "seq",
            "=",
            parameter((seq) => seq),
          ),
      );
      function* readRows(): Generator<{
        seq: number;
        data: Uint8Array | null;
        complete?: Uint8Array;
      }> {
        if (coldArchive) {
          const limit = request.target.maxEventBytes;
          const budget =
            limit !== undefined && Number.isFinite(limit) && limit >= 0
              ? Math.floor(limit)
              : undefined;
          let bytes = 0;
          let separator = 0;
          for (const record of iterateSessionColdRecords(database.db, database.path, coldArchive)) {
            control.throwIfCancelled();
            if (record.kind !== "event" || (fence && record.row.seq >= fence.beforeRawSeq)) {
              continue;
            }
            if (budget !== undefined) {
              bytes += Buffer.byteLength(record.row.event_json, "utf8") + separator;
              separator = 1;
              if (bytes > budget) {
                throw new SqliteJsonlReadBudgetExceededError(
                  `Trajectory transcript store is too large to export (at least ${bytes} bytes; limit ${budget})`,
                );
              }
            }
            if (
              selectedSequences
                ? selectedSequences.has(record.row.seq)
                : request.afterSeq === undefined || record.row.seq > request.afterSeq
            ) {
              yield {
                seq: record.row.seq,
                data: null,
                complete: Buffer.from(record.row.event_json, "utf8"),
              };
            }
          }
          return;
        }
        control.throwIfCancelled();
        const afterSeq = selected ? undefined : request.afterSeq;
        yield* iterateSqliteQuerySync(
          database.db,
          afterSeq === undefined ? rowQuery : rowQuery.where("seq", ">", afterSeq),
        );
      }
      const stream = createSessionTranscriptHydrationStream(encoding, consume, control);
      for (const row of readRows()) {
        const initial =
          row.complete ??
          row.data ??
          expectDefined(readCompressed(row.seq), "compressed transcript snapshot row").data;
        for (let offset = 1; ; offset += SLICE_BYTES) {
          control.throwIfCancelled();
          // A shared subarray would clone the entire event or detach later slices on transfer.
          const owned =
            row.data === null
              ? Uint8Array.from(initial.subarray(offset - 1, offset - 1 + SLICE_BYTES))
              : undefined;
          const data =
            owned ??
            (offset === 1
              ? initial
              : expectDefined(readPart({ seq: row.seq, offset }), "transcript snapshot row").data);
          const endOfEvent = data.byteLength < SLICE_BYTES;
          const pending = stream.writeFrame(
            {
              data,
              endOfEvent,
              ...((selected || request.includeEventJson) && endOfEvent ? { seq: row.seq } : {}),
            },
            owned?.buffer,
          );
          if (pending) {
            await pending;
          }
          if (endOfEvent) {
            break;
          }
        }
      }
      const eventCount = await stream.finish();
      outcome = {
        value:
          selected && "snapshot" in selected
            ? { kind: "streamed-bounded", ...selected, eventCount }
            : { kind: "full", version, eventCount },
      };
    } catch (error) {
      outcome = {
        error:
          sqlitePrimaryResultCode(error) === 1
            ? classifyOpenClawAgentDatabaseReadError(database.db, error)
            : error,
      };
    }
    try {
      try {
        snapshot?.close();
      } finally {
        database.close();
      }
    } catch (cleanupError) {
      throw "error" in outcome
        ? sessionHistoryCleanupError(outcome.error, cleanupError, "database close")
        : cleanupError;
    }
    if ("error" in outcome) {
      throw outcome.error;
    }
    return outcome.value;
  });
}
