import { extractErrorCode, toErrorObject } from "@openclaw/normalization-core/error-coercion";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { isSqliteLockError } from "../infra/sqlite-error-diagnostics.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { scheduleAbsoluteDeadline } from "../utils/absolute-deadline.js";
import type { DB } from "./openclaw-state-db.generated.js";
import { runOpenClawStateWriteTransaction } from "./openclaw-state-db.js";
import {
  createOpenClawStateLeaseLostError,
  formatLeaseRenewalError,
} from "./openclaw-state-lease-error.js";
import type { LeaseHeartbeatCleanup } from "./openclaw-state-lease-heartbeat-cleanup.js";
import {
  createLeaseHeartbeatState,
  leaseHeartbeatState as state,
  LEASE_CONTENTION_RETRY_MS,
} from "./openclaw-state-lease-heartbeat-shared.js";
import type { OpenClawStateLeaseIdentity } from "./openclaw-state-lease.types.js";
import type { OpenClawStateWorkerContext } from "./openclaw-state-worker-context.types.js";

export type { LeaseHeartbeatCleanup } from "./openclaw-state-lease-heartbeat-cleanup.js";

const leaseLog = createSubsystemLogger("state/lease");

/** Parent-scheduled renewal; the lease owner retains each actor operation and its settlement. */
export function startOpenClawStateLeaseTimer(params: {
  identity: { scope: string; key: string };
  observation: BigInt64Array<SharedArrayBuffer>;
  leaseMs: number;
  heartbeatMs: number;
  renew(): Promise<unknown>;
  onRenewError(error: unknown): void;
  onLost(error: Error): void;
}) {
  let stopped = false;
  let expiryClosed = false;
  let renewal: Promise<unknown> | undefined;
  let cancelExpiry: (() => void) | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const clearTimers = () => {
    clearInterval(heartbeat);
    clearTimeout(retry);
    retry = undefined;
    heartbeat = undefined;
  };
  let attempts = 0;
  let failures = 0;
  let attemptStartedAt = 0;
  let attemptExpiry = 0;
  let lastFailure: string | undefined;
  const label = `scope=${JSON.stringify(params.identity.scope)}, key=${JSON.stringify(params.identity.key)}`;
  const renew = () => {
    if (stopped || renewal) {
      return;
    }
    clearTimeout(retry);
    retry = undefined;
    attempts++;
    attemptStartedAt = Date.now();
    attemptExpiry = Number(Atomics.load(params.observation, state.expiresAt));
    lastFailure = undefined;
    const pending = (async () => params.renew())();
    renewal = pending;
    void pending.then(
      () => {
        renewal = undefined;
      },
      (error: unknown) => {
        renewal = undefined;
        lastFailure = formatLeaseRenewalError(error);
        if (extractErrorCode(error) !== "OPENCLAW_STATE_LEASE_LOST") {
          failures++;
          if (failures === 1) {
            leaseLog.warn(
              `state lease renewal failed (${label}, attempt=${attempts}, ${lastFailure})`,
            );
          }
        }
        params.onRenewError(error);
        if (!stopped && isSqliteLockError(error)) {
          // Waiting for the next normal tick can leave no retry before durable expiry.
          retry = setTimeout(renew, LEASE_CONTENTION_RETRY_MS);
          retry.unref?.();
        }
      },
    );
  };
  heartbeat = setInterval(renew, params.heartbeatMs);
  heartbeat.unref?.();
  const checkExpiry = () => {
    cancelExpiry = undefined;
    if (expiryClosed) {
      return;
    }
    // Commit publication can precede the actor reply in the parent's event queue.
    const expiresAt = Number(Atomics.load(params.observation, state.expiresAt));
    if (expiresAt <= Date.now()) {
      stopped = true;
      expiryClosed = true;
      clearTimers();
      // Durable publication can outlive its reply or supersede an earlier failure.
      const detail = renewal
        ? `renewal pending, attempt=${attempts}, pendingSince=${new Date(attemptStartedAt).toISOString()}, pendingMs=${Date.now() - attemptStartedAt}`
        : lastFailure && attemptExpiry === expiresAt
          ? `last renewal failed, attempt=${attempts}, ${lastFailure}`
          : `no renewal attempted since last commit, lastSuccessAgeMs=${Date.now() - (expiresAt - params.leaseMs)}`;
      const message = `state lease expired (${label}, ${detail}, renewalFailures=${failures})`;
      leaseLog.warn(message);
      params.onLost(new Error(message));
      return;
    }
    cancelExpiry = scheduleAbsoluteDeadline(expiresAt, checkExpiry, undefined, { unref: true });
  };
  try {
    checkExpiry();
  } catch (error) {
    clearTimers();
    cancelExpiry?.();
    throw error;
  }
  const stopRenewal = async () => {
    stopped = true;
    clearTimers();
    if (renewal) {
      // The lease owner handles the error; stopping must still join native settlement.
      await Promise.allSettled([renewal]);
    }
  };
  return {
    isExpired: () => Number(Atomics.load(params.observation, state.expiresAt)) <= Date.now(),
    stopRenewal,
    async close() {
      await stopRenewal();
      if (!expiryClosed && failures > 0) {
        leaseLog.warn(
          `state lease released (${label}, attempts=${attempts}, renewalFailures=${failures})`,
        );
      }
      expiryClosed = true;
      cancelExpiry?.();
      cancelExpiry = undefined;
    },
  };
}

/**
 * Renew one state lease from the Gateway thread. A single conditional UPDATE keeps the row
 * alive; losing the row (or its expiry passing) reports loss to the owner.
 */
export function startOpenClawStateLeaseHeartbeat(params: {
  path: string;
  identity: OpenClawStateLeaseIdentity & Parameters<typeof createOpenClawStateLeaseLostError>[0];
  leaseMs: number;
  acquiredAt: number;
  heartbeatMs: number;
  expiresAt: number;
  onLost: (error: Error) => void;
  processOwner?: unknown;
  startupContext?: OpenClawStateWorkerContext;
  retainCleanup?: (cleanup: LeaseHeartbeatCleanup) => void;
  expiryObservation?: BigInt64Array<SharedArrayBuffer>;
  renewDuringStartup?: () => number | Promise<number>;
}) {
  const shared = params.expiryObservation ?? createLeaseHeartbeatState();
  Atomics.store(shared, state.expiresAt, BigInt(params.expiresAt));
  Atomics.store(shared, state.lastRenewedAt, BigInt(params.acquiredAt));
  Atomics.store(shared, state.status, state.ready);
  let stopped = false;
  const lostError = () => createOpenClawStateLeaseLostError(params.identity);
  const assertRunning = () => {
    if (stopped || Atomics.load(shared, state.status) !== state.ready) {
      throw lostError();
    }
  };
  const renewNow = (): number => {
    const renewedAt = Date.now();
    const expiresAt = runOpenClawStateWriteTransaction(
      ({ db }) =>
        executeSqliteQuerySync(
          db,
          getNodeSqliteKysely<Pick<DB, "state_leases">>(db)
            .updateTable("state_leases")
            .set({
              expires_at: renewedAt + params.leaseMs,
              heartbeat_at: renewedAt,
              updated_at: renewedAt,
            })
            .where("scope", "=", params.identity.scope)
            .where("lease_key", "=", params.identity.key)
            .where("owner", "=", params.identity.owner)
            .where("expires_at", ">", renewedAt)
            .returning("expires_at"),
        ).rows[0]?.expires_at ?? undefined,
      { path: params.path },
      { operationLabel: "state.lease.heartbeat", singleStatement: true },
    );
    if (expiresAt === undefined || expiresAt === null) {
      throw lostError();
    }
    Atomics.store(shared, state.expiresAt, BigInt(expiresAt));
    if (Atomics.load(shared, state.ownerFence) === 0n) {
      Atomics.store(shared, state.lastRenewedAt, BigInt(renewedAt));
    }
    return expiresAt;
  };
  const verifyNow = (): number => {
    const now = Date.now();
    const row = runOpenClawStateWriteTransaction(
      ({ db }) =>
        executeSqliteQuerySync(
          db,
          getNodeSqliteKysely<Pick<DB, "state_leases">>(db)
            .selectFrom("state_leases")
            .select("expires_at")
            .where("scope", "=", params.identity.scope)
            .where("lease_key", "=", params.identity.key)
            .where("owner", "=", params.identity.owner)
            .where("expires_at", ">", now),
        ).rows[0],
      { path: params.path },
      { operationLabel: "state.lease.verify", singleStatement: true },
    );
    if (row?.expires_at === undefined || row.expires_at === null) {
      throw lostError();
    }
    return row.expires_at;
  };
  const timer = startOpenClawStateLeaseTimer({
    identity: params.identity,
    observation: shared,
    leaseMs: params.leaseMs,
    heartbeatMs: params.heartbeatMs,
    renew: async () => renewNow(),
    onRenewError: (error) => {
      if (extractErrorCode(error) === "OPENCLAW_STATE_LEASE_LOST") {
        Atomics.store(shared, state.status, state.lost);
        void timer.stopRenewal();
        params.onLost(toErrorObject(error, "state lease lost"));
      }
    },
    onLost: (error) => {
      Atomics.store(shared, state.status, state.lost);
      params.onLost(error);
    },
  });
  const stop = async () => {
    stopped = true;
    Atomics.store(shared, state.status, state.closed);
    await timer.close();
  };
  return {
    ready: Promise.resolve(),
    expiryObservation: shared,
    assertRunning,
    verify: async () => {
      assertRunning();
      return verifyNow();
    },
    renew: async () => {
      assertRunning();
      return renewNow();
    },
    close: stop,
    stop,
    holdOwnerFence() {
      const lastRenewedAt = Atomics.load(shared, state.lastRenewedAt);
      Atomics.store(shared, state.ownerFence, 1n);
      return {
        renewed(expiresAt: number) {
          Atomics.store(shared, state.lastRenewedAt, BigInt(expiresAt - params.leaseMs));
        },
        release(expiresAt?: number) {
          if (expiresAt === undefined) {
            Atomics.store(shared, state.lastRenewedAt, lastRenewedAt);
          } else {
            Atomics.store(shared, state.expiresAt, BigInt(expiresAt));
          }
          Atomics.store(shared, state.ownerFence, 0n);
          Atomics.notify(shared, state.ownerFence);
        },
      };
    },
  };
}
