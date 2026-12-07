import fs from "node:fs";
import path from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { WorkerOptions } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as sqlite from "../../infra/node-sqlite.js";
import { revokeSqliteDatabaseAdmissionsForPath } from "../../infra/sqlite-database-admission.js";
import * as integrity from "../../infra/sqlite-integrity-worker.js";
import * as logging from "../../logging/logger.js";
import { closeCachedOpenClawAgentDatabase } from "../../state/openclaw-agent-db-lifecycle.js";
import { invalidateOpenClawAgentDatabaseValidation } from "../../state/openclaw-agent-db-validation-cache.js";
import {
  closeOpenClawAgentDatabaseByPath,
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../../state/openclaw-state-db.js";
import { resetConfigRuntimeState, setRuntimeConfigSnapshot } from "../config.js";
import {
  appendTranscriptMessage,
  cleanupSessionLifecycleArtifactsCore,
  deleteSessionEntryLifecycle,
  loadSessionEntryReadOnly,
  replaceSessionEntrySync,
  resetSessionEntryLifecycle,
} from "./session-accessor.js";
import { withWorkerSqliteIntegrityCounter } from "./session-accessor.sqlite-integrity-counter.test-support.js";
import { observeNativeSqliteIntegrityChecks } from "./session-accessor.sqlite-native-integrity.test-support.js";
import * as sessionWorker from "./session-accessor.sqlite-replacement-worker.js";
import { runExclusiveSqliteSessionWrite } from "./session-accessor.sqlite-scope.js";

const archiveHook = vi.hoisted(() => ({ afterMaterialize: undefined as (() => void) | undefined }));
vi.mock("./session-accessor.sqlite-archive.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./session-accessor.sqlite-archive.js")>();
  return {
    ...actual,
    materializeSessionStateDeletePlans: async (
      ...args: Parameters<typeof actual.materializeSessionStateDeletePlans>
    ) => {
      const result = await actual.materializeSessionStateDeletePlans(...args);
      archiveHook.afterMaterialize?.();
      return result;
    },
  };
});

const nativeAdmission = vi.hoisted<{
  current?: {
    databasePath: string;
    mode: "integrity" | "historical-check";
    armed: boolean;
    held: boolean;
    checks: SharedArrayBuffer;
    release: SharedArrayBuffer;
    entered: () => void;
  };
}>(() => ({}));
vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      private readonly admissionProbe: typeof nativeAdmission.current;

      constructor(filename: string | URL, options: WorkerOptions = {}) {
        const probe = nativeAdmission.current;
        super(
          filename,
          probe
            ? withWorkerSqliteIntegrityCounter(
                options,
                probe.checks,
                probe.mode === "integrity" ? probe.release : undefined,
                probe.databasePath,
              )
            : options,
        );
        this.admissionProbe = probe;
      }

      override emit(event: string | symbol, ...args: unknown[]): boolean {
        const message = args[0];
        if (
          this.admissionProbe?.mode === "integrity" &&
          event === "message" &&
          args.length === 1 &&
          isRecord(message) &&
          Object.keys(message).length === 2 &&
          message.type === "test-integrity-check" &&
          (message.phase === "checking" || message.phase === "checked")
        ) {
          if (message.phase === "checking") {
            this.admissionProbe.entered();
          }
          return true;
        }
        return super.emit(event, ...args);
      }
    },
  };
});

const roots = createTempDirTracker();
const pending: Promise<unknown>[] = [];
const releases: Array<() => void> = [];
const realIntegrity = integrity.assertSqliteIntegrityInWorker;

beforeEach(() => {
  resetConfigRuntimeState();
  const config = { session: { maintenance: { mode: "warn" as const } } };
  setRuntimeConfigSnapshot(config, config);
});

afterEach(async () => {
  for (const release of releases.splice(0)) {
    release();
  }
  await Promise.allSettled(pending.splice(0));
  nativeAdmission.current = undefined;
  archiveHook.afterMaterialize = undefined;
  await logging.flushLogger();
  logging.resetLogger();
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetConfigRuntimeState();
  roots.cleanup();
});

function own<T>(promise: Promise<T>): Promise<T> {
  pending.push(promise);
  void promise.catch(() => {});
  return promise;
}

function fixture() {
  const root = roots.make("session-lifecycle-admission-");
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  const storePath = path.join(root, "agents", "main", "sessions", "sessions.json");
  const scope = { storePath, sessionKey: "agent:main:cleanup-admission-target" };
  replaceSessionEntrySync(scope, { sessionId: "retained", updatedAt: 1 });
  const database = openOpenClawAgentDatabase({ agentId: "main" });
  const databaseOptions = {
    agentId: "main",
    path: database.path,
    env: { OPENCLAW_STATE_DIR: root },
  };
  closeOpenClawAgentDatabaseByPath(database.path);
  invalidateOpenClawAgentDatabaseValidation(database.path);
  revokeSqliteDatabaseAdmissionsForPath(database.path);
  const target = { canonicalKey: scope.sessionKey, storeKeys: [scope.sessionKey] };
  const deleteEntry = (options: Partial<Parameters<typeof deleteSessionEntryLifecycle>[0]> = {}) =>
    deleteSessionEntryLifecycle({ storePath, target, archiveTranscript: false, ...options });
  return { scope, databaseOptions, target, deleteEntry };
}

const cleanupOptions = {
  sessionKeySegmentPrefix: "dreaming-",
  transcriptContentMarker: "dreaming-marker",
  orphanTranscriptMinAgeMs: 0,
};

it.each(["cold", "warm"] as const)(
  "keeps no-op lifecycle cleanup read-only across a %s ordinary-session fleet",
  async (admission) => {
    const root = roots.make("session-lifecycle-clean-fleet-");
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    const fleet = ["first", "second", "third"].map((agentId) => {
      const storePath = path.join(root, "agents", agentId, "sessions", "sessions.json");
      const scope = { agentId, storePath, sessionKey: `agent:${agentId}:ordinary` };
      const entry = { sessionId: `${agentId}-retained`, updatedAt: 1 };
      replaceSessionEntrySync(scope, entry);
      return { scope, entry, path: openOpenClawAgentDatabase({ agentId }).path };
    });
    const paths = new Set(fleet.map((store) => store.path));
    const opened = vi.spyOn(sqlite, "openNodeSqliteDatabase");
    const inspected = vi.spyOn(integrity, "assertSqliteIntegrityInWorker");
    if (admission === "cold") {
      await closeOpenClawAgentDatabasesAsync();
      closeOpenClawAgentDatabasesForTest();
    }
    opened.mockClear();
    inspected.mockClear();
    for (const { scope, entry } of fleet) {
      await expect(
        cleanupSessionLifecycleArtifactsCore({
          agentId: scope.agentId,
          storePath: scope.storePath,
          ...cleanupOptions,
        }),
      ).resolves.toEqual({ removedEntries: 0, archivedTranscriptArtifacts: 0 });
      expect(loadSessionEntryReadOnly(scope)).toMatchObject(entry);
    }
    expect(
      opened.mock.calls.filter(
        ([pathname, options]) =>
          typeof pathname === "string" && paths.has(pathname) && options?.readOnly !== true,
      ),
    ).toEqual([]);
    expect(inspected.mock.calls.filter(([pathname]) => paths.has(pathname))).toEqual([]);
  },
);

it("retains canonical repair refusal during warm cleanup with no matching artifacts", async () => {
  const f = fixture();
  const database = openOpenClawAgentDatabase(f.databaseOptions);
  database.db
    .prepare("UPDATE session_nodes SET entry_json = ? WHERE session_key = ?")
    .run("{", f.scope.sessionKey);
  await expect(
    cleanupSessionLifecycleArtifactsCore({
      storePath: f.scope.storePath,
      ...cleanupOptions,
    }),
  ).rejects.toThrow("invalid persisted session row requires repair");
  expect(database.db.isTransaction).toBe(false);
  expect(
    database.db
      .prepare("SELECT entry_json FROM session_nodes WHERE session_key = ?")
      .get(f.scope.sessionKey),
  ).toEqual({ entry_json: "{" });
});
