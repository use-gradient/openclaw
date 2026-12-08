import { AsyncLocalStorage } from "node:async_hooks";
import type { DatabaseSync } from "node:sqlite";
import {
  isMainThread,
  MessagePort as MessagePortClass,
  type MessagePort,
  type Transferable,
} from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { StateDatabaseAdmissionPendingError } from "./gateway-state-owner-errors.js";
import { sqlPublicationAnchor } from "./sql-connection.js";
import { stageSqliteTransactionState } from "./sqlite-post-commit.js";
import {
  readSqliteWorkerAdmissionDecision,
  readSqliteWorkerMonotonicNs,
  SqliteWorkerAdmissionTimeoutError,
  SqliteWorkerError,
  type SqliteWorkerAdmissionRequest,
  type SqliteWorkerRequest,
} from "./sqlite-worker-contract.js";
import { SQLITE_COLD_ADMISSION_PENDING } from "./sqlite-worker-database-admission-relay.js";

/** The in-process host side of one operation's admission. */
export type SqliteWorkerAdmissionHost = {
  /** Synchronously decide one native stage; true grants it. */
  decide(request: SqliteWorkerAdmissionRequest, transferList?: readonly Transferable[]): boolean;
  /** Publish committed facts to the operation owner. */
  publishCommitted(facts: unknown): void;
  /** Record the backend's native settlement. */
  settle(settlement: SqliteWorkerNativeSettlement): void;
};

/** Backend-side facts for the operation; `port` bridges task workers to their host owner. */
export type SqliteWorkerOperationContext = {
  /** Native source checks finish before the live authority cells are observed. */
  assertPhysicalSourceCurrent?: () => void;
  host?: SqliteWorkerAdmissionHost;
  port?: MessagePort;
  databaseIdentity?: SqliteWorkerRequest["databaseIdentity"];
  attachment?: { value: unknown };
  refusal?: SqliteWorkerError | InstanceType<typeof SqliteWorkerAdmissionTimeoutError>;
  committed?: { facts: unknown };
  settled?: true;
  sourceReservations?: true;
  pendingReceipts?: Map<DatabaseSync, number>;
  deferredReceipt?: { facts: unknown };
};

/** Native settlement is independent of whether delivery of the result succeeded. */
export type SqliteWorkerOperationSettlement =
  | { kind: "completed" }
  | { kind: "not-entered"; error: unknown }
  | { kind: "unknown"; error: unknown; nativeStopped?: true };

/** Private operation receipts describe completed work; they never grant write authority. */
export type SqliteWorkerNativeSettlement =
  | { kind: "completed"; committed?: { facts: unknown } }
  | { kind: "unknown"; committed?: { facts: unknown } };

export type SqliteWorkerNativeSettlementOwner = {
  readonly committed: { facts: unknown } | undefined;
  readonly settlement: SqliteWorkerNativeSettlement | undefined;
  waitForSettlement(
    deadlineMs: number,
  ): Extract<SqliteWorkerNativeSettlement, { kind: "completed" }>;
};

/** The store resolves this from the executing owner's settlement evidence. */
export type RetainedWorkerTransactionAdmission = {
  readonly settled: Promise<SqliteWorkerOperationSettlement>;
  /** Actual native retirement, including failed-close recovery after an unknown outcome. */
  readonly nativeStopped?: Promise<void>;
};

/** Observe each finish after the previously installed handler, including failure. */
export function observeSqliteWorkerAdmissionFinish(
  admission: { finish(outcome?: "not-entered"): void | Promise<void> },
  observer: () => void,
): void {
  const finish = admission.finish.bind(admission);
  admission.finish = (outcome) => {
    let pending: void | Promise<void>;
    try {
      pending = finish(outcome);
    } catch (error) {
      observer();
      throw error;
    }
    if (pending) {
      return pending.finally(observer);
    }
    return observer();
  };
}

export type CapturedSqliteWorkerCommitReceipt =
  | { kind: "inline"; facts: unknown; payloadBytes: number }
  | { kind: "oversized"; serialized: Uint8Array };

export function captureSqliteWorkerCommitReceipt(
  facts: unknown,
): CapturedSqliteWorkerCommitReceipt {
  // Detach the facts so a producer's later mutation cannot change the publication.
  return { kind: "inline", facts: structuredClone(facts), payloadBytes: 0 };
}

const DECISION_PENDING = 0;
const DECISION_GRANTED = 1;
const DECISION_REFUSED = 2;
const DECISION_TIMED_OUT = 3;

/**
 * A task worker reaches its host admission through the operation's private port. Requests use
 * the one decision wire (`readSqliteWorkerAdmissionDecision`), so database-admission relays and
 * bridged operation ports answer the same message.
 */
function bridgeHost(port: MessagePort): SqliteWorkerAdmissionHost {
  return {
    decide(request, transferList = []) {
      if (isMainThread) {
        // Every host runs on the Gateway thread; waiting here for its reply would never end.
        throw new SqliteWorkerError(
          "SQLite admission cannot be bridged from the Gateway thread",
          "unavailable",
        );
      }
      const decision = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
      const deadlineNs =
        request.deadlineMs === undefined
          ? undefined
          : readSqliteWorkerMonotonicNs() + BigInt(request.deadlineMs) * 1_000_000n;
      port.postMessage(
        {
          ...request,
          decision: decision.buffer,
          ports: transferList.filter((value) => value instanceof MessagePortClass),
        },
        [...transferList],
      );
      while (Atomics.load(decision, 0) === DECISION_PENDING) {
        const remainingMs =
          deadlineNs === undefined
            ? undefined
            : Number(deadlineNs - readSqliteWorkerMonotonicNs()) / 1e6;
        if (remainingMs !== undefined && remainingMs <= 0) {
          Atomics.compareExchange(decision, 0, DECISION_PENDING, DECISION_TIMED_OUT);
        } else {
          Atomics.wait(decision, 0, DECISION_PENDING, remainingMs);
        }
      }
      const outcome = Atomics.load(decision, 0);
      if (
        outcome === SQLITE_COLD_ADMISSION_PENDING &&
        request.stage === "prepare" &&
        isRecord(request.facts) &&
        request.facts.kind === "schema-maintenance" &&
        typeof request.facts.databasePath === "string"
      ) {
        const databasePath = request.facts.databasePath;
        throw new StateDatabaseAdmissionPendingError(
          databasePath,
          `OpenClaw state at ${databasePath} is undergoing schema admission; retry when it finishes.`,
        );
      }
      if (outcome === DECISION_TIMED_OUT) {
        throw new SqliteWorkerAdmissionTimeoutError();
      }
      return outcome === DECISION_GRANTED;
    },
    publishCommitted(facts) {
      // Same receipt shape the store worker posted, so port observers read `committed.facts`.
      port.postMessage({ kind: "native-commit", committed: { facts } });
    },
    settle(settlement) {
      port.postMessage({ kind: "native-settlement", settlement });
    },
  };
}

/** Resolve the host side of an operation, bridging a worker's private port when needed. */
export function resolveSqliteWorkerAdmissionHost(
  owner: SqliteWorkerOperationContext,
): SqliteWorkerAdmissionHost {
  if (!owner.host) {
    if (!owner.port) {
      throw new SqliteWorkerError(
        "SQLite operation requires its retained admission",
        "unavailable",
      );
    }
    owner.host = bridgeHost(owner.port);
  }
  return owner.host;
}

/** Host side of the port bridge: answer one worker message, returning whether it was ours. */
export function receiveSqliteWorkerAdmissionMessage(
  host: SqliteWorkerAdmissionHost,
  message: unknown,
): boolean {
  if (typeof message !== "object" || message === null) {
    return false;
  }
  const record = message as Record<string, unknown>;
  const received = readSqliteWorkerAdmissionDecision(message);
  if (received) {
    const { decision, expired, request } = received;
    // An abandoned request must not start late domain work.
    if (expired()) {
      return true;
    }
    const ports = Array.isArray(record.ports)
      ? record.ports.filter((value): value is MessagePort => value instanceof MessagePortClass)
      : [];
    let granted = false;
    try {
      granted = host.decide(request, ports);
    } finally {
      const answer = granted ? DECISION_GRANTED : DECISION_REFUSED;
      if (Atomics.compareExchange(decision, 0, DECISION_PENDING, answer) === DECISION_PENDING) {
        Atomics.notify(decision, 0);
      }
    }
    return true;
  }
  if (record.kind === "native-commit") {
    host.publishCommitted((record.committed as { facts: unknown } | undefined)?.facts);
    return true;
  }
  if (record.kind === "native-settlement") {
    host.settle(record.settlement as SqliteWorkerNativeSettlement);
    return true;
  }
  return false;
}

function deferNativeCommitReceipt(
  owner: SqliteWorkerOperationContext,
  database: DatabaseSync,
  facts: unknown,
  delivery: "commit" | "settlement",
): void {
  const anchor = sqlPublicationAnchor(database);
  const counts = (owner.pendingReceipts ??= new Map());
  const pending = (delta: number) => {
    const count = (counts.get(anchor) ?? 0) + delta;
    if (count === 0) {
      counts.delete(anchor);
    } else {
      counts.set(anchor, count);
    }
  };
  if (
    !stageSqliteTransactionState(anchor, {
      stage: () => pending(1),
      rollback: () => pending(-1),
      commit() {
        pending(-1);
        owner.committed = { facts };
        if (delivery === "commit") {
          resolveSqliteWorkerAdmissionHost(owner).publishCommitted(facts);
        } else {
          owner.deferredReceipt = { facts };
        }
      },
    })
  ) {
    throw new Error("SQLite worker receipt requires a transaction publication owner");
  }
}

/** The executing backend calls this only after its native settlement check. */
export function settleSqliteWorkerOperationContext(
  owner: SqliteWorkerOperationContext,
  kind: "completed" | "unknown",
): void {
  if (owner.settled) {
    return;
  }
  owner.settled = true;
  const host = resolveSqliteWorkerAdmissionHost(owner);
  if (owner.deferredReceipt) {
    host.publishCommitted(owner.deferredReceipt.facts);
    owner.deferredReceipt = undefined;
  }
  host.settle({ kind, ...(owner.committed ? { committed: owner.committed } : {}) });
}

export type WorkerAdmissionScope = {
  owner: SqliteWorkerOperationContext;
  active: boolean;
};

// Source and bundled modules can load separate copies in one process; share the carrier.
export const currentSqliteWorkerOperationAdmission = resolveGlobalSingleton(
  Symbol.for("openclaw.sqliteWorkerOperationAdmission"),
  () => new AsyncLocalStorage<WorkerAdmissionScope>(),
);

function requireActiveScope(message: string): WorkerAdmissionScope {
  const scope = currentSqliteWorkerOperationAdmission.getStore();
  if (!scope?.active) {
    throw new SqliteWorkerError(message, "unavailable");
  }
  return scope;
}

/** Record facts only after the real transaction commits, before native settlement is announced. */
export function deferSqliteWorkerCommitReceipt(
  database: DatabaseSync,
  facts: unknown,
  delivery: "commit" | "settlement" = "commit",
): void {
  const scope = requireActiveScope("SQLite receipt requires its retained admission");
  deferNativeCommitReceipt(scope.owner, database, structuredClone(facts), delivery);
}

/** Reuse a detached capture; publication still belongs to COMMIT. */
export function deferCapturedSqliteWorkerCommitReceipt(
  database: DatabaseSync,
  captured: Extract<CapturedSqliteWorkerCommitReceipt, { kind: "inline" }>,
  delivery: "commit" | "settlement" = "commit",
): void {
  const scope = requireActiveScope("SQLite receipt requires its retained admission");
  deferNativeCommitReceipt(scope.owner, database, captured.facts, delivery);
}

/** A typed fenced write cannot commit without its destination owner's settlement evidence. */
export function assertSqliteWorkerCommitReceiptPending(database: DatabaseSync): void {
  const scope = currentSqliteWorkerOperationAdmission.getStore();
  if (!scope?.active || !scope.owner.pendingReceipts?.get(sqlPublicationAnchor(database))) {
    throw new SqliteWorkerError(
      "SQLite source fence requires a destination commit receipt",
      "closed",
    );
  }
}
