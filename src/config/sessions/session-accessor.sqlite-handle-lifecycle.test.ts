import assert from "node:assert/strict";
import path from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { closeCachedOpenClawAgentDatabase } from "../../state/openclaw-agent-db-lifecycle.js";
import {
  closeOpenClawAgentDatabaseByPath,
  closeOpenClawAgentDatabaseByPathAsync,
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../io.js";
import {
  applySessionEntryLifecycleMutation,
  appendTranscriptMessage,
  loadSessionEntry,
  loadTranscriptEvents,
  loadTranscriptEventsSync,
  patchSessionEntryCore,
  persistSessionTranscriptTurn,
  replaceSessionEntry,
  withTranscriptWriteLock,
} from "./session-accessor.js";
import { readSessionTranscriptMessageEventPage } from "./session-accessor.sqlite-active-events.js";
import { replaceSessionEntrySync } from "./session-accessor.sqlite-entry.js";
import { clearHistoryNavigation } from "./session-accessor.sqlite-history.test-support.js";
import { applySessionEntryCanonicalReplacements } from "./session-accessor.sqlite-replacement-projection.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";
import { enforceSqliteSessionHistoryDiskBudget } from "./session-history-eviction.js";
import { resolveSqliteTargetFromSessionStorePath } from "./session-sqlite-target.js";
import {
  startSessionTranscriptIndexReconcile,
  waitForSessionTranscriptIndexReconcile,
  waitForSessionTranscriptProjection,
} from "./session-transcript-reconcile.js";
import { useReconcileWorkerObserver } from "./session-transcript-reconcile.test-support.js";
import { withSessionTranscriptWriteAssertion } from "./transcript-write-context.js";

vi.mock("node:worker_threads", async () =>
  (await import("./session-transcript-reconcile.test-support.js")).createObservedWorkerThreads(),
);

const observer = useReconcileWorkerObserver();
const archiveMaterializationHook = vi.hoisted(() => ({
  afterMaterialize: undefined as (() => void) | undefined,
}));

// Close the cached handle after the real archive worker yields back to its caller.
vi.mock("./session-accessor.sqlite-archive.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./session-accessor.sqlite-archive.js")>();
  return {
    ...actual,
    materializeSessionHistoryEvictionPlan: async (
      ...args: Parameters<typeof actual.materializeSessionHistoryEvictionPlan>
    ) => {
      const result = await actual.materializeSessionHistoryEvictionPlan(...args);
      archiveMaterializationHook.afterMaterialize?.();
      return result;
    },
  };
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("SQLite session handle lifecycle", () => {
  let scope: { sessionId: string; sessionKey: string; storePath: string };
  let databasePath: string;
  const databaseOptions = () => ({ agentId: "main", path: databasePath });
  const openDatabase = () => openOpenClawAgentDatabase(databaseOptions());
  const persist = (messages: Parameters<typeof persistSessionTranscriptTurn>[1]["messages"]) =>
    persistSessionTranscriptTurn(scope, { messages, touchSessionEntry: false });
  function evictHandle(database: ReturnType<typeof openDatabase>) {
    closeCachedOpenClawAgentDatabase(database);
    expect(database.db.isOpen).toBe(false);
  }
  async function seedRepair() {
    await persist([{ eventId: "target", message: { role: "user", content: "target" } }]);
    const database = openDatabase();
    database.db.prepare("UPDATE session_transcript_index_state SET needs_rebuild = 1").run();
    return database;
  }
  function runMessage(
    eventId: string,
    role: string,
    content: string,
    fields: Record<string, unknown> = {},
  ) {
    return { eventId, message: { role, content, ...fields } };
  }

  beforeEach(async () => {
    scope = {
      sessionId: "handle-session",
      sessionKey: "agent:main:handle-session",
      storePath: path.join(tempDirs.make("openclaw-session-handle-"), "sessions.json"),
    };
    setRuntimeConfigSnapshot({ session: { store: scope.storePath } });
    await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    databasePath = resolveSqliteTargetFromSessionStorePath(scope.storePath).path!;
  });

  afterEach(async () => {
    archiveMaterializationHook.afterMaterialize = undefined;
    await closeOpenClawAgentDatabasesAsync();
    closeOpenClawAgentDatabasesForTest();
    clearRuntimeConfigSnapshot();
  });

  it("releases a transcript read after JSON parsing fails mid-stream", async () => {
    const events = [
      { type: "message", id: "first", message: { role: "user", content: "first" } },
      { type: "message", id: "second", message: { role: "assistant", content: "second" } },
      { type: "message", id: "third", message: { role: "user", content: "third" } },
    ];
    await replaceTranscriptEvents(scope, events);
    const database = openDatabase();
    const row = database.db
      .prepare(
        "SELECT seq, event_json FROM transcript_events WHERE session_id = ? ORDER BY seq LIMIT 1 OFFSET ?",
      )
      .get(scope.sessionId, 1) as { seq: number; event_json: string };
    const update = database.db.prepare(
      "UPDATE transcript_events SET event_json = ? WHERE session_id = ? AND seq = ?",
    );
    update.run("{malformed", scope.sessionId, row.seq);

    expect(() => loadTranscriptEventsSync(scope)).toThrow(SyntaxError);
    expect(database.db.isTransaction).toBe(false);
    // A leaked iterator can retain a read lock even after the transaction rolls back.
    expect(database.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()).toMatchObject({
      busy: 0,
    });

    update.run(row.event_json, scope.sessionId, row.seq);
    expect(loadTranscriptEventsSync(scope)).toEqual(events);
    await appendTranscriptMessage(scope, {
      message: { role: "assistant", content: "after failure" },
    });
    await expect(loadTranscriptEvents(scope)).resolves.toEqual([
      ...events,
      expect.objectContaining({ message: expect.objectContaining({ content: "after failure" }) }),
    ]);
  });

  it.each(["native", "worker"] as const)(
    "reads complete mirror facts across key batches (%s)",
    async (route) => {
      const messages = Array.from({ length: 901 }, (_, index) => ({
        eventId: "event-" + index,
        parentId: index === 0 ? null : "event-" + (index - 1),
        message: { role: "user", content: "body " + index, idempotencyKey: "mirror-" + index },
      }));
      await persist(messages);
      const database = openDatabase();
      const generation = database.db
        .prepare("SELECT generation FROM transcript_rewrite_watermarks WHERE session_id = ?")
        .get(scope.sessionId)?.generation;

      const read = () =>
        withTranscriptWriteLock(scope, async (transcript) => {
          const count = messages.length;
          const keys = messages.map(({ message }) => message.idempotencyKey);
          const counter = trackSqliteStatementExecutions(
            requireNativeSqliteDatabase(database.db),
            ["reads"],
            (query) => (query.startsWith("select ") ? "reads" : null),
          );
          try {
            const facts = await transcript.readMessageFacts({ idempotencyKeys: keys });
            expect([...facts.existingIdempotencyKeys]).toEqual(keys);
            expect([...facts.messagesByIdempotencyKey]).toEqual(
              messages.map(({ message }) => [message.idempotencyKey, message]),
            );
            expect([...facts.anchorsByIdempotencyKey]).toEqual(
              messages.map(({ eventId, parentId, message }, index) => [
                message.idempotencyKey,
                {
                  agentId: "main",
                  sessionId: scope.sessionId,
                  sessionKey: scope.sessionKey,
                  storePath: database.path,
                  generation,
                  entryId: eventId,
                  rawSeq: index + 1,
                  effectiveParentId: parentId,
                  activeMessagePosition: index,
                  idempotencyKey: message.idempotencyKey,
                },
              ]),
            );
            expect([...facts.anchorsByIdempotencyKey.values()].every(Object.isFrozen)).toBe(true);
            // Both routes now read on this thread.
            expect.soft(counter.counts.reads, "selected " + count).toBeLessThanOrEqual(12);
            expect
              .soft(counter.rowCounts.reads, "selected " + count)
              .toBeLessThanOrEqual(count + 10);
          } finally {
            counter.restore();
          }
        });
      if (route === "native") {
        // Released opaque guards retain the synchronous reader used by this batching proof.
        await withSessionTranscriptWriteAssertion(scope, () => {}, read);
      } else {
        await read();
      }
    },
  );

  it.each([false, true])(
    "limits message facts to the active branch (fallback=%s)",
    async (fallback) => {
      await persist([
        {
          eventId: "root",
          parentId: null,
          message: { role: "user", content: "root", idempotencyKey: "root" },
        },
        {
          eventId: "abandoned",
          parentId: "root",
          message: { role: "assistant", content: "old", idempotencyKey: "abandoned" },
        },
        {
          eventId: "active",
          parentId: "root",
          message: { role: "assistant", content: "new", idempotencyKey: "active" },
        },
      ]);
      await withTranscriptWriteLock(scope, async (transcript) => {
        if (fallback) {
          openDatabase().db.exec("DELETE FROM session_transcript_index_state");
        }
        const query = { idempotencyKeys: ["root", "abandoned", "active", "missing"] };
        const all = await transcript.readMessageFacts(query);
        expect([...all.existingIdempotencyKeys]).toEqual(["root", "abandoned", "active"]);
        const visible = await transcript.readMessageFacts({ ...query, activeBranchOnly: true });
        expect([...visible.existingIdempotencyKeys]).toEqual(["root", "active"]);
        expect([...visible.messagesByIdempotencyKey.keys()]).toEqual(["root", "active"]);
      });
    },
  );

  it("reads assistant run candidates alongside older idempotency keys", async () => {
    const messages = [
      runMessage("old-key", "assistant", "old answer", { idempotencyKey: "old-delivery" }),
      runMessage("run-input", "user", "question", { idempotencyKey: "source-run:user" }),
      ...Array.from({ length: 20 }, (_, index) =>
        runMessage(`tool-${index}`, "toolResult", "Unneeded tool output ".repeat(128), {
          __openclaw: { runId: "source-run" },
        }),
      ),
      runMessage("run-answer", "assistant", "delivered answer", {
        __openclaw: { runId: "source-run" },
      }),
    ];
    await persist(messages);
    runOpenClawAgentWriteTransaction(
      (database) => clearHistoryNavigation(database, scope.sessionId),
      databaseOptions(),
    );
    const facts = await withTranscriptWriteLock(scope, (transcript) =>
      transcript.readMessageFacts({
        idempotencyKeys: ["old-delivery"],
        sourceRunId: "source-run",
      }),
    );
    expect(facts.sourceEvents).toMatchObject([{ id: "run-answer" }]);
    expect(facts.messagesByIdempotencyKey.get("old-delivery")).toEqual({
      role: "assistant",
      content: "old answer",
      idempotencyKey: "old-delivery",
    });
    expect(facts.anchorsByIdempotencyKey.get("old-delivery")?.entryId).toBe("old-key");
  });
  it.each([
    ["missing projection", "DELETE FROM session_transcript_index_state"],
    ["ahead projection", "UPDATE session_transcript_index_state SET indexed_seq = 100"],
    [
      "unclassified projection",
      "UPDATE session_transcript_active_events SET context_eligible = NULL",
    ],
    ["missing generation", "DELETE FROM transcript_rewrite_watermarks"],
  ])("retains mirror messages without certifying anchors for %s", async (_name, mutation) => {
    const message = { role: "user", content: "retained", idempotencyKey: "mirror-state" };
    const appended = await appendTranscriptMessage(scope, { message });
    expect(appended?.anchor?.activeMessagePosition).toBe(0);
    const database = openDatabase();

    await withTranscriptWriteLock(scope, async (transcript) => {
      database.db.exec(mutation);
      const facts = await transcript.readMessageFacts({
        idempotencyKeys: [message.idempotencyKey],
      });
      expect([...facts.existingIdempotencyKeys]).toEqual([message.idempotencyKey]);
      expect([...facts.messagesByIdempotencyKey]).toEqual([[message.idempotencyKey, message]]);
      expect([...facts.anchorsByIdempotencyKey]).toEqual([]);
    });
  });

  it("retires automatic maintenance with its database owner before reopening", async () => {
    const canonicalScope = {
      ...scope,
      storePath: path.join(
        tempDirs.make("openclaw-maintenance-retirement-"),
        "agents",
        "main",
        "sessions",
        "sessions.json",
      ),
    };
    await replaceSessionEntry(canonicalScope, {
      sessionId: canonicalScope.sessionId,
      updatedAt: 1,
    });
    const retiredPath = resolveSqliteTargetFromSessionStorePath(canonicalScope.storePath).path;
    const staleDashboardScope = {
      ...canonicalScope,
      sessionId: "stale-dashboard",
      sessionKey: "agent:main:dashboard:stale",
    };
    replaceSessionEntrySync(staleDashboardScope, {
      sessionId: staleDashboardScope.sessionId,
      updatedAt: 1,
    });
    const database = openOpenClawAgentDatabase({ agentId: "main", path: retiredPath });
    const writerStarted = createDeferred();
    const writerRelease = createDeferred();
    const blockedWrite = patchSessionEntryCore(
      canonicalScope,
      async () => {
        writerStarted.resolve();
        await writerRelease.promise;
        return { label: "replacement handle write" };
      },
      { skipMaintenance: true },
    );
    try {
      await writerStarted.promise;
      await yieldToEventLoop();
      expect(loadSessionEntry(staleDashboardScope)?.archivedAt).toBeUndefined();

      expect(closeOpenClawAgentDatabaseByPath(retiredPath)).toBe(true);
      expect(database.db.isOpen).toBe(false);
      writerRelease.resolve();
      await expect(blockedWrite).rejects.toThrow("Agent database execution admission is closed");
      await closeOpenClawAgentDatabaseByPathAsync(retiredPath);

      const replacement = openOpenClawAgentDatabase({ agentId: "main", path: retiredPath });
      expect(replacement.db.isOpen).toBe(true);
      expect(loadSessionEntry(canonicalScope)).toMatchObject({
        sessionId: canonicalScope.sessionId,
      });
      expect(loadSessionEntry(staleDashboardScope)?.archivedAt).toBeUndefined();
    } finally {
      writerRelease.resolve();
      await blockedWrite.catch(() => undefined);
    }
  });

  it("cancels a projection wait while its worker is stalled", async () => {
    const target = databaseOptions();
    await seedRepair();
    let stalledWorker: Worker | undefined;
    const workerStarted = createDeferred();
    observer.beforeCreate = (filename, options) =>
      stalledWorker
        ? { filename, options }
        : { filename: "setInterval(() => {}, 1_000)", options: { eval: true } };
    observer.onTask = ({ worker }) => {
      stalledWorker ??= worker;
      workerStarted.resolve();
    };
    startSessionTranscriptIndexReconcile(target);
    const controller = new AbortController();
    const abortReason = new Error("cancel stalled projection wait");

    try {
      const ready = waitForSessionTranscriptProjection(scope, controller.signal).then(
        () => ({ kind: "resolved" as const }),
        (error: unknown) => ({ kind: "rejected" as const, error }),
      );
      await workerStarted.promise;
      controller.abort(abortReason);
      const outcome = await Promise.race([
        ready,
        new Promise<{ kind: "still-waiting" }>((resolve) => {
          setTimeout(() => resolve({ kind: "still-waiting" }), 250);
        }),
      ]);
      assert(outcome.kind === "rejected", "Projection wait must reject after cancellation");
      // Status reads keep the reason; native timer cancellation wraps it.
      if (outcome.error !== abortReason) {
        assert(outcome.error instanceof Error);
        expect(outcome.error.name).toBe("AbortError");
        expect(outcome.error.cause).toBe(abortReason);
      }
    } finally {
      await stalledWorker?.terminate();
      await waitForSessionTranscriptIndexReconcile(target);
    }
  });
});
