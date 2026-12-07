import { AsyncLocalStorage } from "node:async_hooks";
import type { MessagePort } from "node:worker_threads";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { createSqliteWorkerPortAdmission } from "./sqlite-database-admission-relay-owner.js";
import { runAsSqliteStoreHost } from "./sqlite-store-thread.js";
import {
  SqliteWorkerError,
  type SqliteWorkerAdmissionRequest,
  type SqliteWorkerAdmissionHandler as AdmissionHandler,
  type SqliteWorkerDatabaseAuthority as DatabaseAuthority,
  type SqliteWorkerRequest,
} from "./sqlite-worker-contract.js";
import {
  receiveSqliteWorkerAdmissionMessage,
  type RetainedWorkerTransactionAdmission,
  type SqliteWorkerAdmissionHost,
  type SqliteWorkerNativeSettlement,
  type SqliteWorkerNativeSettlementOwner,
} from "./sqlite-worker-operation-settlement.js";

export {
  deferSqliteWorkerCommitReceipt,
  deferCapturedSqliteWorkerCommitReceipt,
  assertSqliteWorkerCommitReceiptPending,
} from "./sqlite-worker-operation-settlement.js";
export type { SqliteWorkerAdmissionRequest } from "./sqlite-worker-contract.js";
export { requestSqliteWorkerOperationAdmission } from "./sqlite-writer-admission-client.js";
export {
  withSqliteWorkerOperationAdmission,
  withSqliteWorkerOperationAdmissionAsync,
  requestSqliteWorkerSchemaMaintenance,
  takeSqliteWorkerOperationAdmissionAttachment,
} from "./sqlite-worker-operation-scope.js";
export { createSqliteDatabaseAdmissionRelay } from "./sqlite-database-admission-relay-owner.js";

type AdmissionFailureSource = "authority" | "domain" | "protocol";

/**
 * One operation's admission owner. Stores run backends on this thread, so every stage
 * request is decided synchronously by the caller's handler.
 */
export type SqliteWorkerOperationAdmission = SqliteWorkerNativeSettlementOwner & {
  requestClass?: string;
  readonly attachment?: { value: unknown };
  readonly failure: unknown;
  readonly failureSource: AdmissionFailureSource | undefined;
  readonly cleanupFailures: readonly unknown[];
  readonly host: SqliteWorkerAdmissionHost;
  /** Private port for a task worker that requests stages from another thread. */
  readonly port: MessagePort;
  observeRequests(observer: (request: SqliteWorkerAdmissionRequest) => void): void;
  service(): void;
  finish(outcome?: "not-entered"): void | Promise<void>;
  bindDatabaseAuthority(authority: DatabaseAuthority): void;
  abortConstruction(): void;
};

export type SqliteWorkerAdmissionFactory = (operation: RetainedWorkerTransactionAdmission) => {
  admission: SqliteWorkerOperationAdmission;
  nativeLocations: readonly string[];
  databaseIdentity?: SqliteWorkerRequest["databaseIdentity"];
};

type CommitObserver = (committed: { facts: unknown }) => void;

/** Observe committed facts; observers must bind before the operation starts. */
export function observeSqliteWorkerCommittedFacts(
  admission: SqliteWorkerOperationAdmission,
  observer: CommitObserver,
): void {
  const bind = commitObserverBindings.get(admission);
  if (!bind) {
    throw new SqliteWorkerError("SQLite admission has no native receipt owner", "unavailable");
  }
  bind(observer);
}

const commitObserverBindings = new WeakMap<
  SqliteWorkerOperationAdmission,
  (observer: CommitObserver) => void
>();

/**
 * `prepare` runs before each domain decision. Stages are decided synchronously on this
 * thread, so only its synchronous prefix precedes the grant; the rest is revalidation.
 */
export function createSqliteWorkerOperationAdmission(
  admit: AdmissionHandler,
  attachment?: unknown,
  prepare?: (request: SqliteWorkerAdmissionRequest) => Promise<void>,
): SqliteWorkerOperationAdmission {
  // Finish drops these, so a retained admission keeps its receipts, not the request's closures.
  let callbacks:
    | {
        admit: AdmissionHandler;
        prepare: typeof prepare;
        snapshot: ReturnType<typeof AsyncLocalStorage.snapshot>;
      }
    | undefined = {
    admit,
    prepare,
    snapshot: AsyncLocalStorage.snapshot(),
  };
  // Owner callbacks run as the host even when a backend requests them synchronously.
  const inOwnerContext = <A extends unknown[], R>(fn: (...args: A) => R, ...args: A): R =>
    runAsSqliteStoreHost(() => (callbacks ? callbacks.snapshot(fn, ...args) : fn(...args)));
  const commitObservers: CommitObserver[] = [];
  const cleanupFailures: unknown[] = [];
  let observeRequest: ((request: SqliteWorkerAdmissionRequest) => void) | undefined;
  let failure: { error: unknown; source: AdmissionFailureSource } | undefined;
  let committed: { facts: unknown } | undefined;
  let settlement: SqliteWorkerNativeSettlement | undefined;
  let databaseAuthority: (DatabaseAuthority & { lease?: { release(): void } }) | undefined;
  let closed = false;
  let started = false;
  const recordFailure = (error: unknown, source: AdmissionFailureSource) => {
    // A handled domain refusal cannot hide a later authority or protocol failure.
    if (!failure || (failure.source === "domain" && source !== "domain")) {
      failure = { error, source };
    }
  };
  const host: SqliteWorkerAdmissionHost = {
    decide(original, transferList = []) {
      // Facts crossed a copy boundary between threads; keep host and backend objects apart.
      const request = structuredClone(original, { transfer: [...transferList] });
      started = true;
      if (closed) {
        recordFailure(
          new SqliteWorkerError("SQLite worker admission is closed", "closed"),
          "authority",
        );
        return false;
      }
      if (observeRequest) {
        inOwnerContext(observeRequest, request);
      }
      if (
        request.stage === "prepare" &&
        isRecord(request.facts) &&
        request.facts.kind === "schema-maintenance"
      ) {
        // One process owns its databases; schema work needs no separate lease.
        return true;
      }
      let decided: boolean | undefined;
      const grant = (beforeRelease?: () => void) => {
        if (closed || decided !== undefined) {
          return false;
        }
        beforeRelease?.();
        decided = true;
        return true;
      };
      try {
        const current = callbacks;
        if (!current) {
          throw new SqliteWorkerError("SQLite worker admission is closed", "closed");
        }
        if (current.prepare) {
          void inOwnerContext(current.prepare, request).catch(() => undefined);
        }
        inOwnerContext(current.admit, request, grant);
      } catch (error) {
        decided ??= false;
        recordFailure(error, "domain");
        return false;
      }
      if (decided !== true) {
        recordFailure(
          new SqliteWorkerError("SQLite worker admission was not granted", "closed"),
          "domain",
        );
        return false;
      }
      return true;
    },
    publishCommitted(facts) {
      const publication = { facts };
      committed = publication;
      try {
        inOwnerContext(() => {
          for (const observer of commitObservers) {
            observer(publication);
          }
        });
      } catch (error) {
        recordFailure(
          Object.assign(
            new SqliteWorkerError("SQLite committed facts publication failed", "outcome-unknown"),
            { cause: error },
          ),
          "protocol",
        );
      }
    },
    settle(value) {
      settlement = value;
    },
  };
  // A task worker also opens its databases through this port, so the port owner must
  // answer database-file admissions as well as bridge stage requests to `host`.
  let files: ReturnType<typeof createSqliteWorkerPortAdmission> | undefined;
  const admission: SqliteWorkerOperationAdmission = {
    host,
    get port() {
      if (!files) {
        files = createSqliteWorkerPortAdmission((message) =>
          receiveSqliteWorkerAdmissionMessage(host, message),
        );
        if (databaseAuthority) {
          files.bindDatabaseAuthority(databaseAuthority);
        }
      }
      return files.port;
    },
    attachment: attachment === undefined ? undefined : { value: attachment },
    observeRequests(observer) {
      if (closed || observeRequest) {
        throw new SqliteWorkerError(
          "SQLite request observation is already bound or closed",
          "closed",
        );
      }
      observeRequest = observer;
    },
    bindDatabaseAuthority(authority) {
      if (closed || databaseAuthority) {
        throw new SqliteWorkerError(
          "SQLite database authority is already bound or closed",
          "closed",
        );
      }
      databaseAuthority = { ...authority };
      files?.bindDatabaseAuthority(authority);
    },
    get failure() {
      return failure?.error ?? files?.failure;
    },
    get failureSource() {
      return failure?.source ?? files?.failureSource;
    },
    get cleanupFailures() {
      return files ? [...cleanupFailures, ...files.cleanupFailures] : cleanupFailures;
    },
    get committed() {
      return committed;
    },
    get settlement() {
      return settlement;
    },
    waitForSettlement() {
      if (failure !== undefined) {
        throw toErrorObject(failure.error, "SQLite worker admission failed");
      }
      if (settlement?.kind === "completed") {
        return settlement;
      }
      throw new SqliteWorkerError("SQLite worker native settlement is unknown", "outcome-unknown");
    },
    service() {
      files?.service();
    },
    abortConstruction() {
      if (started) {
        throw new SqliteWorkerError(
          "SQLite admission construction has already received work",
          "closed",
        );
      }
      void admission.finish();
    },
    finish(outcome) {
      if (closed) {
        return undefined;
      }
      admission.service();
      closed = true;
      // Accepted worker-side file creations finish before the port owner releases.
      const filesClosed = files?.finish(outcome);
      if (!settlement && outcome === "not-entered" && !committed) {
        settlement = { kind: "completed" };
      }
      observeRequest = undefined;
      commitObservers.length = 0;
      callbacks = undefined;
      if (databaseAuthority?.lease) {
        try {
          databaseAuthority.lease.release();
        } catch (error) {
          cleanupFailures.push(error);
        }
      }
      databaseAuthority = undefined;
      return filesClosed;
    },
  };
  commitObserverBindings.set(admission, (observer) => {
    if (closed || started) {
      throw new SqliteWorkerError("SQLite commit observation is closed or started", "closed");
    }
    commitObservers.push(observer);
  });
  return admission;
}
