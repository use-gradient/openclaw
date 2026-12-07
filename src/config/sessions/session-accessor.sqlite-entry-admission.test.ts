import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import {
  collectNestedErrorCandidates,
  extractErrorCode,
} from "@openclaw/normalization-core/error-coercion";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { listDirectoryTreeStrictSync } from "../../infra/directory-walk.js";
import * as integrity from "../../infra/sqlite-integrity-worker.js";
import * as writerQueue from "../../shared/store-writer-queue.js";
import {
  closeOpenClawAgentDatabaseByPath,
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../../state/openclaw-state-db.js";
import { resetConfigRuntimeState, setRuntimeConfigSnapshot } from "../config.js";
import { resolveStateDir } from "../paths.js";
import {
  loadSessionEntry,
  onSessionIdentityMutation,
  patchSessionEntryCore,
  createSessionEntryWithTranscript,
} from "./session-accessor.js";
import {
  patchSessionEntryTarget,
  replaceSessionEntry,
  replaceSessionEntrySync,
} from "./session-accessor.sqlite-entry.js";
import {
  resolveSqliteScope,
  runExclusiveSqliteSessionWrite,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { memorySessionActorOwners } from "./session-actor-memory-owner.js";

const roots = createTempDirTracker();
const pending: Promise<unknown>[] = [];
const releases: Array<() => void> = [];
let queued = vi.spyOn(writerQueue, "runQueuedStoreWrite");

beforeEach(() => {
  resetConfigRuntimeState();
  setRuntimeConfigSnapshot({}, {});
  queued = vi.spyOn(writerQueue, "runQueuedStoreWrite");
});

afterEach(async () => {
  for (const release of releases.splice(0)) {
    release();
  }
  await Promise.allSettled(pending.splice(0));
  // Join the actual default-budget kicks too; this suite does not disable retention.
  let joined = -1;
  while (joined !== queued.mock.results.length) {
    joined = queued.mock.results.length;
    await Promise.allSettled(
      queued.mock.results.flatMap((result) => (result.type === "return" ? [result.value] : [])),
    );
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  memorySessionActorOwners.reset();
  if (worker.gate) {
    expect([...worker.gate.workers].every((observed) => observed.threadId === -1)).toBe(true);
    worker.gate = undefined;
  }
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

function fixture(sessionKey = "agent:main:admission") {
  const root = roots.make("session-patch-admission-");
  const env = { OPENCLAW_STATE_DIR: root };
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  const scope = { agentId: "main", env, sessionKey };
  replaceSessionEntrySync(scope, { sessionId: "original", updatedAt: 1 });
  const database = openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteScope(scope)));
  return { root, env, scope, database, databasePath: database.path };
}

async function memoryFixture() {
  const root = roots.make("session-memory-patch-admission-");
  const env = { OPENCLAW_STATE_DIR: root };
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  const scope = { agentId: "main", env, sessionKey: "agent:main:dashboard:incognito-admission" };
  await createSessionEntryWithTranscript(scope, () => ({
    ok: true,
    entry: { sessionId: "original", updatedAt: 1, incognito: true },
  }));
  return { root, env, scope };
}

it.each(["sessions.json", "custom.json"])(
  "keeps concurrent first writes in one custom store (%s)",
  async (filename) => {
    const root = roots.make("session-patch-first-writes-");
    const env = { OPENCLAW_STATE_DIR: root };
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    const storePath = path.join(root, "custom-store", filename);
    const entries = ["first", "second", "third"].map((name) => ({
      sessionKey: `agent:main:${name}`,
      entry: {
        sessionId: `session-${name}`,
        updatedAt: Date.now(),
      },
    }));
    await Promise.all(
      entries.map(({ sessionKey, entry }) =>
        own(replaceSessionEntry({ env, storePath, sessionKey }, entry)),
      ),
    );
    expect(
      entries.map(({ sessionKey }) => loadSessionEntry({ env, storePath, sessionKey })?.sessionId),
    ).toEqual(entries.map(({ entry }) => entry.sessionId));
    expect(
      fs.readdirSync(path.dirname(storePath)).filter((entryName) => entryName.endsWith(".sqlite")),
    ).toHaveLength(1);
  },
);

it.each(["worker", "legacy callback", "incognito"] as const)(
  "admits %s updater invocation through its owner",
  async (mode) => {
    const f = mode === "incognito" ? await memoryFixture() : fixture();
    const native = vi.spyOn(integrity, "assertSqliteIntegrityInWorker");
    let called = false;
    const operation = own(
      patchSessionEntryCore(
        f.scope,
        () => {
          called = true;
          return { label: mode };
        },
        {
          skipMaintenance: true,
          assertCommitAllowed: mode === "legacy callback" ? () => {} : undefined,
        },
      ),
    );
    await expect(operation).resolves.toMatchObject({ label: mode });
    expect(called).toBe(true);
    expect(native).not.toHaveBeenCalled();
    if (mode === "incognito") {
      expect(fs.readdirSync(f.root)).toEqual([]);
    }
  },
);

it("returns an accepted unchanged patch receipt without publishing a new source", async () => {
  const f = fixture();
  const options = { skipMaintenance: true, preserveActivity: true };
  await patchSessionEntryCore(f.scope, () => ({}), options);
  const onCommitted = vi.fn();
  const onCommittedSource = vi.fn();
  const committed = await patchSessionEntryCore(f.scope, () => ({}), {
    ...options,
    onCommitted,
    onCommittedSource,
  });
  expect(committed).toMatchObject({ sessionId: "original", updatedAt: 1 });
  expect(onCommitted).toHaveBeenCalledExactlyOnceWith(committed);
  expect(onCommittedSource).not.toHaveBeenCalled();
  expect(loadSessionEntry(f.scope)).toEqual(committed);
});
