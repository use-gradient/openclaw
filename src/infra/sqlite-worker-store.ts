import { existsSync } from "node:fs";
import path from "node:path";
import { isPromise } from "node:util/types";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { notifyListeners } from "../shared/listeners.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db-cache.js";
import { OPENCLAW_SQLITE_BUSY_TIMEOUT_MS } from "../state/openclaw-state-db-contract.js";
import { hydrateOpenClawStateWorkerError } from "../state/openclaw-state-worker-error.js";
import { isSqliteLockError } from "./sqlite-error-diagnostics.js";
import { SQLITE_WORKER_SOURCE_FENCE } from "./sqlite-source-fence-contract.js";
import { runAsSqliteStoreBackend } from "./sqlite-store-thread.js";
import { readSqliteTransactionBeginCount, withSqliteBeginBusySlice } from "./sqlite-transaction.js";
import type {
  SqliteWorkerAdmissionCleanup,
  SqliteWorkerInputPreparation,
  SqliteWorkerInputRetention,
  SqliteWorkerOpenCustody,
  SqliteWorkerStoreOptions,
} from "./sqlite-worker-broker.types.js";
import {
  SQLITE_WORKER_CLOSE_RECEIPT,
  SQLITE_WORKER_OPERATION_CLEANUP,
  SQLITE_WORKER_PREPARE_ADMITTED,
  SQLITE_WORKER_PREPARE_COMMAND,
  SqliteWorkerError,
  SqliteWorkerOpenRefusedError,
  type SqliteWorkerCloseReceipt,
  type SqliteWorkerCommand,
  type SqliteWorkerExecuteOptions,
  type SqliteWorkerOperations,
  type SqliteWorkerPreparedBackend,
  type SqliteWorkerStore,
} from "./sqlite-worker-contract.js";
import {
  readDatabasePathIdentitySync,
  type DatabasePathIdentity,
} from "./sqlite-worker-identity.js";
import {
  createSqliteWorkerOperationAdmission,
  type SqliteWorkerAdmissionFactory,
  type SqliteWorkerAdmissionRequest,
} from "./sqlite-worker-operation-admission.js";
import {
  withSqliteWorkerOperationAdmission,
  withSqliteWorkerOperationAdmissionAsync,
} from "./sqlite-worker-operation-scope.js";
import {
  settleSqliteWorkerOperationContext,
  type SqliteWorkerOperationContext,
  type SqliteWorkerOperationSettlement,
} from "./sqlite-worker-operation-settlement.js";
import {
  captureSqliteWorkerStateContext,
  runWithSqliteWorkerStateContext,
  type SqliteWorkerStateContext,
} from "./sqlite-worker-state-context.js";

export {
  SqliteWorkerError,
  type SqliteWorkerBackend,
  type SqliteWorkerCommand,
  type SqliteWorkerOperations,
  type SqliteWorkerStore,
} from "./sqlite-worker-contract.js";
export type { SqliteWorkerInputPreparation } from "./sqlite-worker-broker.types.js";

/**
 * SQLite stores run their backends on the calling thread. Each actor owns one backend
 * (one database + module) and serializes its operations; node:sqlite is synchronous.
 */
type Actor = {
  /** Store map key: canonical opening path plus backend module. */
  mapKey: string;
  /** Physical identity key, re-read after the backend opens (creation turns path: into file:). */
  key: string;
  databasePath: string;
  identity: DatabasePathIdentity;
  backend: SqliteWorkerPreparedBackend<SqliteWorkerOperations>;
  stateContext?: SqliteWorkerStateContext;
  references: number;
  tail: Promise<unknown>;
  closed: boolean;
  closing?: Promise<void>;
  nativeStopped: ReturnType<typeof createDeferredCore<void>>;
  nativeLost: Set<(reason: Error) => void>;
  closeReceipt?: SqliteWorkerCloseReceipt;
  /** The latest command certified it refused before opening the agent's native handle. */
  openRefused: boolean;
};

type OperationScope = {
  stateContext?: SqliteWorkerStateContext;
  assertCurrent?: (commandType: PropertyKey) => void;
  createAdmission?: SqliteWorkerAdmissionFactory;
  active: boolean;
  pending: Set<Promise<unknown>>;
};

type Client = {
  actor: Actor;
  sealed: boolean;
  pending: Set<Promise<unknown>>;
  retireIdle?: () => Promise<void> | undefined;
};

type Host = {
  actors: Map<string, Actor>;
  clients: WeakMap<object, Client>;
};

function host(): Host {
  return resolveGlobalSingleton(
    Symbol.for("openclaw.sqliteInProcessStores"),
    (): Host => ({ actors: new Map(), clients: new WeakMap() }),
    async (current) => {
      // Retire every backend (and its retained database borrow) before closing shared state.
      const results = await Promise.allSettled([...current.actors.values()].map(closeActor));
      await closeOpenClawStateDatabaseAsync();
      const failures = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (failures.length > 0) {
        throw new AggregateError(failures, "SQLite store close failed");
      }
    },
    "shared-state",
  );
}

function withCallerErrors<T>(result: Promise<T>): Promise<T> {
  return result.catch((error: unknown) => {
    if (error instanceof Error) {
      throw hydrateOpenClawStateWorkerError(error);
    }
    throw error;
  });
}

function assertSynchronous(value: unknown, phase: string): void {
  if (isPromise(value) || (isRecord(value) && typeof value.then === "function")) {
    if (isPromise(value)) {
      void value.catch(() => {});
    }
    throw new Error(`SQLite store ${phase} must remain synchronous`);
  }
}

function inFacts<T>(context: SqliteWorkerStateContext | undefined, operation: () => T): T {
  return runAsSqliteStoreBackend(() =>
    context ? runWithSqliteWorkerStateContext(context, operation) : operation(),
  );
}

function retainOnActor<T>(actor: Actor, operation: () => Promise<T>): Promise<T> {
  const result = actor.tail.then(operation, operation);
  actor.tail = result.catch(() => undefined);
  return result;
}

async function executeOnActor(
  actor: Actor,
  command: { type: PropertyKey; input: unknown },
  options: SqliteWorkerExecuteOptions,
  scope: OperationScope | undefined,
): Promise<unknown> {
  if (actor.closed) {
    throw new SqliteWorkerError("SQLite worker store is closed", "closed");
  }
  options.signal?.throwIfAborted();
  scope?.assertCurrent?.(command.type);
  // Any command may open or write natively; only its own refusal certificate restores this.
  actor.openRefused = false;
  // Commands and results cross a copy boundary, as they did between threads.
  const typed = structuredClone({
    type: command.type,
    input: command.input,
  }) as SqliteWorkerCommand<SqliteWorkerOperations>;
  if (options.transferredInput) {
    if (!isRecord(typed.input)) {
      throw new Error("Transferred SQLite input requires an object command input");
    }
    Object.assign(typed.input, options.transferredInput);
  }
  const { backend } = actor;
  const facts = scope?.stateContext ?? actor.stateContext;
  let owner: SqliteWorkerOperationContext | undefined;
  const inActor = <T>(operation: () => T): T =>
    inFacts(facts, () =>
      owner ? withSqliteWorkerOperationAdmission(owner, operation) : operation(),
    );
  /**
   * Settle an entered command as its store worker did, on success and failure alike: verify
   * no transaction is left open, then run the command's cleanup (e.g. close a publication
   * binding). A backend left unsettled is retired, as its worker was.
   */
  let unsettled: { error: unknown } | undefined;
  const settle = (): boolean => {
    let verified = true;
    try {
      inActor(() => backend.assertSettled?.());
    } catch (error) {
      verified = false;
      unsettled = { error };
    }
    let cleanupFailure: unknown;
    if (verified) {
      try {
        inActor(() => backend[SQLITE_WORKER_OPERATION_CLEANUP]?.(typed));
        inActor(() => backend.assertSettled?.());
      } catch (error) {
        cleanupFailure = error;
        process.emitWarning(
          new Error("SQLite store operation completed before its cleanup failed", {
            cause: error,
          }),
        );
      }
    }
    if (owner) {
      settleSqliteWorkerOperationContext(owner, verified ? "completed" : "unknown");
    }
    if (!verified || cleanupFailure !== undefined) {
      retireUnsettledActor(actor);
    }
    return verified;
  };
  await inFacts(facts, () => backend[SQLITE_WORKER_PREPARE_COMMAND]?.(typed.type));
  try {
    const preparation = inFacts(facts, () => backend.prepare?.(typed));
    if (preparation !== undefined) {
      await preparation;
    }
  } catch (error) {
    settle();
    throw error;
  }
  options.signal?.throwIfAborted();
  scope?.assertCurrent?.(command.type);
  const settled = createDeferredCore<SqliteWorkerOperationSettlement>();
  const retained = scope?.createAdmission?.({
    settled: settled.promise,
    nativeStopped: actor.nativeStopped.promise,
  });
  const admission = retained?.admission;
  owner = admission
    ? {
        host: admission.host,
        attachment: admission.attachment,
        databaseIdentity: retained.databaseIdentity,
      }
    : undefined;
  let executed = false;
  let settledCleanly = false;
  let refusedBeforeOpen = false;
  let outcome: SqliteWorkerOperationSettlement = { kind: "completed" };
  try {
    let value: unknown;
    try {
      if (backend[SQLITE_WORKER_PREPARE_ADMITTED]) {
        const admitted = () => backend[SQLITE_WORKER_PREPARE_ADMITTED]?.(typed);
        const current = owner;
        await inFacts(facts, () =>
          current ? withSqliteWorkerOperationAdmissionAsync(current, admitted) : admitted(),
        );
      }
      if (inActor(() => backend[SQLITE_WORKER_SOURCE_FENCE]?.(typed))) {
        throw new SqliteWorkerError("SQLite source fences are not supported in-process", "closed");
      }
      executed = true;
      value = await executeWithLockRetry(() => inActor(() => backend.execute(typed)));
      assertSynchronous(value, "operations");
    } catch (error) {
      // A failed command that left no open transaction rolled back cleanly.
      settledCleanly = settle();
      refusedBeforeOpen = error instanceof SqliteWorkerOpenRefusedError;
      // An unhandled refusal reports the owner's original refusal. A backend that handled a
      // domain refusal (e.g. a failed startup repair kept as its integrity verdict) reports
      // its own outcome, as the worker reply did.
      throw admission?.failure !== undefined &&
        (admission.failureSource !== "domain" || surfacesRefusal(error, owner?.refusal))
        ? admission.failure
        : error;
    }
    if (!settle()) {
      throw unsettled?.error;
    }
    settledCleanly = true;
    if (admission?.failure !== undefined && admission.failureSource !== "domain") {
      throw admission.failure;
    }
    return structuredClone(value);
  } catch (error) {
    outcome =
      !executed || settledCleanly
        ? executed
          ? { kind: "completed" }
          : { kind: "not-entered", error }
        : { kind: "unknown", error };
    throw error;
  } finally {
    try {
      await admission?.finish(outcome.kind === "not-entered" ? "not-entered" : undefined);
    } finally {
      // Lease cleanup keeps the agent's restart proof only for a clean pre-open refusal.
      actor.openRefused = refusedBeforeOpen && settledCleanly && !admission?.cleanupFailures.length;
      settled.resolve(outcome);
    }
  }
}

/**
 * A command that met another connection's write lock before beginning any transaction did
 * nothing, so it waits off the event loop and retries within the usual busy timeout. Each
 * attempt bounds its native lock wait to one short slice; the worker thread used to block.
 */
const LOCK_WAIT_SLICE_MS = 25;

async function executeWithLockRetry<T>(execute: () => T): Promise<T> {
  const deadline = performance.now() + OPENCLAW_SQLITE_BUSY_TIMEOUT_MS;
  for (let delayMs = 5; ; delayMs = Math.min(delayMs * 2, 100)) {
    const begun = readSqliteTransactionBeginCount();
    try {
      return withSqliteBeginBusySlice(LOCK_WAIT_SLICE_MS, execute);
    } catch (error) {
      if (
        !isSqliteLockError(error) ||
        readSqliteTransactionBeginCount() !== begun ||
        performance.now() + delayMs >= deadline
      ) {
        throw error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}

function surfacesRefusal(error: unknown, refusal: unknown): boolean {
  for (let current = error, depth = 0; current !== undefined && depth < 8; depth++) {
    if (current === refusal) {
      return true;
    }
    current = isRecord(current) ? (current.originalError ?? current.cause) : undefined;
  }
  return false;
}

/** Fail queued work fast and close the backend once the current command returns. */
function retireUnsettledActor(actor: Actor): void {
  if (actor.closed) {
    return;
  }
  notifyListeners(
    actor.nativeLost,
    new SqliteWorkerError("SQLite store backend was left unsettled", "closed"),
  );
  void closeActor(actor).catch(() => {});
  actor.closed = true;
  if (host().actors.get(actor.mapKey) === actor) {
    host().actors.delete(actor.mapKey);
  }
}

function createClient<Operations extends SqliteWorkerOperations>(
  actor: Actor,
  retireIdle?: () => Promise<void> | undefined,
): SqliteWorkerStore<Operations> {
  const client: Client = { actor, sealed: false, pending: new Set(), retireIdle };
  let closed: Promise<void> | undefined;
  const store: SqliteWorkerStore<Operations> = {
    execute: (command, options = {}) => {
      if (client.sealed) {
        return Promise.reject(new SqliteWorkerError("SQLite worker store is closed", "closed"));
      }
      const operation = withCallerErrors(
        retainOnActor(actor, () => executeOnActor(actor, command, options, undefined)),
      );
      client.pending.add(operation);
      const settled = () => client.pending.delete(operation);
      void operation.then(settled, settled);
      // SAFETY: The typed backend owns this result.
      return operation as Promise<Operations[typeof command.type]["output"]>;
    },
    close: () => {
      closed ??= (async () => {
        client.sealed = true;
        await Promise.allSettled(client.pending);
        await releaseActor(actor);
      })();
      return closed;
    },
  };
  host().clients.set(store, client);
  return store;
}

async function closeActor(actor: Actor): Promise<void> {
  actor.closing ??= retainOnActor(actor, async () => {
    actor.closed = true;
    if (host().actors.get(actor.mapKey) === actor) {
      host().actors.delete(actor.mapKey);
    }
    try {
      await inFacts(actor.stateContext, () => actor.backend.close());
      actor.closeReceipt = inFacts(actor.stateContext, () =>
        actor.backend[SQLITE_WORKER_CLOSE_RECEIPT]?.(),
      );
    } finally {
      actor.nativeStopped.resolve();
    }
  });
  return actor.closing;
}

function releaseActor(actor: Actor): Promise<void> {
  actor.references -= 1;
  if (actor.references > 0) {
    return Promise.resolve();
  }
  return closeActor(actor);
}

async function openActor(
  options: SqliteWorkerStoreOptions,
  stateContext: SqliteWorkerStateContext | undefined,
  assertCurrent: (() => void) | undefined,
  custody: SqliteWorkerOpenCustody,
): Promise<Actor | undefined> {
  custody.signal?.throwIfAborted();
  assertCurrent?.();
  const databasePath = path.resolve(options.databasePath);
  if (options.existingOnly && !existsSync(databasePath)) {
    return undefined;
  }
  const moduleUrl = options.moduleUrl.href;
  const opening = readDatabasePathIdentitySync(databasePath);
  const mapKey = `${opening.canonicalPath}\0${moduleUrl}`;
  const existing = host().actors.get(mapKey);
  if (existing && !existing.closed) {
    existing.references += 1;
    if (custody.onNativeLost) {
      existing.nativeLost.add(custody.onNativeLost);
    }
    return existing;
  }
  const module: unknown = await import(moduleUrl);
  custody.signal?.throwIfAborted();
  assertCurrent?.();
  const factoryName = options.existingOnly
    ? "openExistingSqliteWorkerBackend"
    : "createSqliteWorkerBackend";
  if (!isRecord(module) || typeof module[factoryName] !== "function") {
    throw new Error(`SQLite store module must export ${factoryName}`);
  }
  const factory = module[factoryName] as (
    input: unknown,
    context: { databasePath: string; existingIdentity?: string; preparation?: unknown },
  ) => SqliteWorkerPreparedBackend<SqliteWorkerOperations>;
  const facts = stateContext ? captureSqliteWorkerStateContext(stateContext) : undefined;
  const input = structuredClone(options.input);
  const nativeStopped = createDeferredCore<void>();
  const settled = createDeferredCore<SqliteWorkerOperationSettlement>();
  const retained = custody.createAdmission?.({
    settled: settled.promise,
    nativeStopped: nativeStopped.promise,
  });
  const owner: SqliteWorkerOperationContext | undefined = retained
    ? { host: retained.admission.host, attachment: retained.admission.attachment }
    : undefined;
  let backend: SqliteWorkerPreparedBackend<SqliteWorkerOperations>;
  let outcome: SqliteWorkerOperationSettlement = { kind: "completed" };
  try {
    backend = await inFacts(facts, () => {
      const open = () => {
        if (owner) {
          const request: SqliteWorkerAdmissionRequest = { stage: "open", facts: input };
          retained?.admission.host.decide(request) ||
            (() => {
              throw (
                retained?.admission.failure ??
                new SqliteWorkerError("SQLite transaction admission was refused", "closed")
              );
            })();
        }
        return factory(input, {
          databasePath,
          ...(custody.preparation !== undefined ? { preparation: custody.preparation } : {}),
          ...(options.existingOnly ? { existingIdentity: opening.key } : {}),
        });
      };
      return owner ? withSqliteWorkerOperationAdmissionAsync(owner, open) : open();
    });
    if (owner) {
      settleSqliteWorkerOperationContext(owner, "completed");
    }
  } catch (error) {
    nativeStopped.resolve();
    if (error instanceof SqliteWorkerOpenRefusedError) {
      // Refused before agent open: nothing ran. Report the owner's (or its own) original refusal.
      const refusal = retained?.admission.failure ?? error.originalError;
      outcome = { kind: "not-entered", error: refusal };
      throw refusal;
    }
    const failure = retained?.admission.failure;
    if (
      failure !== undefined &&
      retained?.admission.failureSource === "domain" &&
      !retained.admission.committed &&
      (surfacesRefusal(error, failure) || surfacesRefusal(error, owner?.refusal))
    ) {
      // A refused stage stopped this synchronous open before it committed anything.
      outcome = { kind: "completed" };
      throw failure;
    }
    outcome = { kind: "unknown", error };
    throw error;
  } finally {
    try {
      await retained?.admission.finish();
    } finally {
      settled.resolve(outcome);
    }
  }
  if (
    !isRecord(backend) ||
    typeof backend.execute !== "function" ||
    typeof backend.close !== "function"
  ) {
    throw new Error("SQLite store module returned an invalid backend");
  }
  const identity = readDatabasePathIdentitySync(databasePath);
  const actor: Actor = {
    mapKey,
    key: identity.key,
    databasePath,
    identity,
    backend,
    stateContext: facts,
    references: 1,
    tail: Promise.resolve(),
    closed: false,
    nativeStopped,
    nativeLost: new Set(custody.onNativeLost ? [custody.onNativeLost] : []),
    openRefused: false,
  };
  host().actors.set(mapKey, actor);
  return actor;
}

async function openStore<Operations extends SqliteWorkerOperations>(
  options: SqliteWorkerStoreOptions,
  stateContext?: SqliteWorkerStateContext,
  assertCurrent?: () => void,
  custody: SqliteWorkerOpenCustody = {},
): Promise<SqliteWorkerStore<Operations> | undefined> {
  const actor = await openActor(options, stateContext, assertCurrent, custody);
  if (!actor) {
    return undefined;
  }
  const cleanup: SqliteWorkerAdmissionCleanup = { pending: false, close: async () => {} };
  custody.retainCleanup?.(cleanup);
  custody.onNativeStopped?.(
    actor.nativeStopped.promise,
    () => actor.closeReceipt,
    () => actor.openRefused,
  );
  return createClient<Operations>(actor, custody.retireIdle);
}

/** Retain one store through local reconciliation; the callback must not await its own close. */
export function runSqliteWorkerStoreOperation<Operations extends SqliteWorkerOperations, T>(
  store: SqliteWorkerStore<Operations>,
  operation: (scope: Pick<SqliteWorkerStore<Operations>, "execute">) => T | Promise<T>,
  stateContext?: SqliteWorkerStateContext,
  assertCurrent?: (commandType: PropertyKey) => void,
  createAdmission?: SqliteWorkerAdmissionFactory,
): Promise<T> {
  const client = host().clients.get(store);
  if (!client || client.sealed) {
    return Promise.reject(new SqliteWorkerError("SQLite worker store is closed", "closed"));
  }
  const scope: OperationScope = {
    ...(stateContext ? { stateContext: captureSqliteWorkerStateContext(stateContext) } : {}),
    assertCurrent,
    createAdmission,
    active: true,
    pending: new Set(),
  };
  const { actor } = client;
  return withCallerErrors(
    (async () => {
      try {
        return await operation({
          execute: (command, options = {}) => {
            if (!scope.active || client.sealed) {
              return Promise.reject(
                new SqliteWorkerError("SQLite worker store is closed", "closed"),
              );
            }
            const pending = withCallerErrors(
              retainOnActor(actor, () => executeOnActor(actor, command, options, scope)),
            );
            scope.pending.add(pending);
            client.pending.add(pending);
            const settled = () => {
              scope.pending.delete(pending);
              client.pending.delete(pending);
            };
            void pending.then(settled, settled);
            // SAFETY: The exact admitted store retains its typed backend.
            return pending as Promise<Operations[typeof command.type]["output"]>;
          },
        });
      } finally {
        scope.active = false;
        await Promise.allSettled(scope.pending);
      }
    })(),
  );
}

/** Gateway startup loads the store close owner before an update can replace its chunk. */
export function prepareSqliteWorkerBrokerClose(): Promise<unknown> {
  host();
  return Promise.resolve();
}

/** Input bytes no longer cross threads; the preparation only preserves the call shape. */
export function reserveSqliteWorkerInputPreparation(
  _bytes: number,
  _retention: SqliteWorkerInputRetention = "stream",
): SqliteWorkerInputPreparation {
  return {
    assertCurrent: () => {},
    handoff: (dispatch) => dispatch(),
    release: () => {},
  };
}

/** Writes request authority before BEGIN and again immediately before COMMIT. */
export function runSqliteWorkerStoreWrite<Operations extends SqliteWorkerOperations, T>(
  store: SqliteWorkerStore<Operations>,
  operation: (scope: Pick<SqliteWorkerStore<Operations>, "execute">) => Promise<T>,
  assertCurrent: () => void,
  nativeLocations: readonly string[],
): Promise<T> {
  return runSqliteWorkerStoreOperation(
    store,
    operation,
    undefined,
    assertCurrent,
    createSqliteWorkerWriteAdmission(assertCurrent, nativeLocations),
  );
}

export function createSqliteWorkerWriteAdmission(
  assertCurrent: (request: SqliteWorkerAdmissionRequest) => void,
  nativeLocations: readonly string[],
  attachment?: unknown,
  prepare?: (request: SqliteWorkerAdmissionRequest) => Promise<void>,
): SqliteWorkerAdmissionFactory {
  return () => {
    let phase: "waiting" | "transaction" | "commit" = "waiting";
    return {
      nativeLocations,
      admission: createSqliteWorkerOperationAdmission(
        (request, grant) => {
          if (
            !(
              ((phase === "waiting" || phase === "transaction") &&
                request.stage === "transaction") ||
              (phase === "transaction" && request.stage === "commit")
            )
          ) {
            throw new Error("SQLite worker write authority requested out of order");
          }
          assertCurrent(request);
          if (!grant()) {
            throw new Error("SQLite worker write authority expired");
          }
          phase = request.stage === "transaction" ? "transaction" : "commit";
        },
        attachment,
        prepare,
      ),
    };
  };
}

/** Read the store's recorded lifecycle state without probing native storage. */
export function isSqliteWorkerStoreAvailable(store: object): boolean {
  const client = host().clients.get(store);
  return client !== undefined && !client.sealed && !client.actor.closed;
}

/** Internal identity for the existing canonical actor, never a transferable authority. */
export function getSqliteWorkerActorIdentity(
  store: object,
): Readonly<{ key: string; databasePath: string; identity: DatabasePathIdentity }> {
  const client = host().clients.get(store);
  if (!client || client.sealed || !client.actor.stateContext) {
    throw new SqliteWorkerError("SQLite shared actor binding is unavailable", "closed");
  }
  return client.actor;
}

export function retireSqliteWorkerActor(identity: object): Promise<void> {
  for (const actor of host().actors.values()) {
    if (actor === identity) {
      notifyListeners(actor.nativeLost, new SqliteWorkerError("SQLite actor retired", "closed"));
      return closeActor(actor);
    }
  }
  return Promise.resolve();
}

/** Stores close with their last client; no orphaned shared-state cleanup can remain. */
export function hasUnclaimedSharedStateSqliteCleanup(_databasePath: string): boolean {
  return false;
}

export function closeUnclaimedSharedStateSqliteWorkers(_databasePath: string): Promise<void> {
  return Promise.resolve();
}

export function openSqliteWorkerStore<Operations extends SqliteWorkerOperations>(
  options: SqliteWorkerStoreOptions & { existingOnly: true },
): Promise<SqliteWorkerStore<Operations> | undefined>;
export function openSqliteWorkerStore<Operations extends SqliteWorkerOperations>(
  options: SqliteWorkerStoreOptions & { existingOnly?: false },
): Promise<SqliteWorkerStore<Operations>>;
export function openSqliteWorkerStore<Operations extends SqliteWorkerOperations>(
  options: SqliteWorkerStoreOptions,
): Promise<SqliteWorkerStore<Operations> | undefined>;
export function openSqliteWorkerStore<Operations extends SqliteWorkerOperations>(
  options: SqliteWorkerStoreOptions,
): Promise<SqliteWorkerStore<Operations> | undefined> {
  return withCallerErrors(openStore<Operations>(options));
}

/** Open the canonical per-agent execution store. */
export function openAgentDatabaseSqliteWorkerStore<Operations extends SqliteWorkerOperations>(
  options: SqliteWorkerStoreOptions,
  custody: {
    startupPreparation?: boolean;
    stateContext?: SqliteWorkerStateContext;
    stateDatabasePath?: string;
    onNativeLost?: SqliteWorkerOpenCustody["onNativeLost"];
    onNativeStopped?: SqliteWorkerOpenCustody["onNativeStopped"];
    signal?: AbortSignal;
    assertCurrent(): void;
    createAdmission: SqliteWorkerAdmissionFactory;
  },
): Promise<SqliteWorkerStore<Operations> | undefined> {
  custody.assertCurrent();
  return withCallerErrors(
    openStore<Operations>(options, custody.stateContext, () => custody.assertCurrent(), {
      createAdmission: custody.createAdmission,
      stateDatabasePath: custody.stateDatabasePath,
      onNativeLost: custody.onNativeLost,
      onNativeStopped: custody.onNativeStopped,
      signal: custody.signal,
    }),
  );
}

/** Open the canonical shared-state store. */
export function openSharedStateSqliteWorkerStore<Operations extends SqliteWorkerOperations>(
  options: Omit<SqliteWorkerStoreOptions, "input">,
  stateContext: SqliteWorkerStateContext,
  assertCurrent?: () => void,
  lifecycle?: SqliteWorkerOpenCustody,
): Promise<SqliteWorkerStore<Operations> | undefined> {
  return withCallerErrors(
    openStore<Operations>({ ...options, input: undefined }, stateContext, assertCurrent, lifecycle),
  );
}
