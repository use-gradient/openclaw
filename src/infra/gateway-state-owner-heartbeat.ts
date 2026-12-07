import fs from "node:fs";
import { MessageChannel } from "node:worker_threads";
import { coerceErrorMessage, toErrorObject } from "@openclaw/normalization-core/error-coercion";
import { requestCliParentTermination } from "../../cli-parent-lifetime.mjs";
import { RESPAWN_SIGNAL_FORCE_KILL_GRACE_MS } from "../../gateway-shutdown-budget.mjs";
import { createDeferredCore } from "../shared/deferred.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { settlesWithin } from "../shared/settle-within.js";
import { hasErrnoCode } from "./errno.js";
import { GATEWAY_OWNER_HEARTBEAT_MS } from "./gateway-lock-payload.js";
import { runGatewayStateOwnerHeartbeat } from "./gateway-state-owner-heartbeat.runtime.js";
import {
  type GatewayStateOwnerHeartbeatData,
  type GatewayStateOwnerVerification,
  type GatewayStateOwnerHeartbeatLoss,
  isGatewayStateOwnerLockSnapshotCurrent,
} from "./gateway-state-owner-heartbeat.runtime.js";

const now = Date.now.bind(Date);

type StateOwnerLock = { lockPath: string; verifyStillHeld(): boolean };
type HeartbeatEvent =
  | string
  | null
  | GatewayStateOwnerVerification
  | GatewayStateOwnerHeartbeatLoss;

function captureLock(lock: StateOwnerLock) {
  const raw = fs.readFileSync(lock.lockPath, "utf8");
  if (!lock.verifyStillHeld()) {
    throw new Error("OpenClaw state ownership is no longer current");
  }
  return raw;
}

/** Process and schema owners share one renewal worker and one failure deadline. */
export function startGatewayStateOwnerHeartbeat(
  heldLocks: ReadonlySet<StateOwnerLock>,
  onLost: (error: Error, lockPath?: string) => void,
) {
  const locks: Record<string, string> = {};
  for (const lock of heldLocks) {
    locks[lock.lockPath] = captureLock(lock);
  }
  const rootPath = Object.keys(locks)[0];
  if (!rootPath) {
    throw new Error("Gateway state ownership requires a held lock");
  }
  const rootIdentity = fs.statSync(rootPath, { bigint: true });
  return runInDetachedAsyncContext(() => {
    const lastBeat = new BigInt64Array(new SharedArrayBuffer(BigInt64Array.BYTES_PER_ELEMENT));
    // Match the lock's mtime clock; Bun workers have independent hrtime origins.
    Atomics.store(lastBeat, 0, BigInt(now()));
    const { port1, port2 } = new MessageChannel();
    // The renewal loop runs on this thread; a private channel stands in for its parent port.
    const control = new MessageChannel();
    let exited = false;
    const worker = {
      get threadId() {
        return exited ? -1 : 0;
      },
      postMessage: (message: unknown) => control.port1.postMessage(message),
      ref: () => control.port1.ref(),
      terminate: async () => {
        exited = true;
        control.port1.close();
        return 0;
      },
    };
    const closed = createDeferredCore();
    control.port1.on("message", (message: unknown) => {
      if (message === "closed") {
        exited = true;
        closed.resolve();
      }
    });
    control.port1.unref();
    runGatewayStateOwnerHeartbeat(
      {
        clock: "epoch",
        locks: { ...locks },
        intervalMs: GATEWAY_OWNER_HEARTBEAT_MS,
        failureMs: 60_000,
        lastBeat: lastBeat.buffer,
        events: port2,
      } satisfies GatewayStateOwnerHeartbeatData,
      control.port2,
    );
    control.port2.unref();
    port2.unref();
    let nextVerification = 0;
    const pending = new Map<
      number,
      { resolve: (current: boolean) => void; reject: (error: Error) => void }
    >();
    const rejectPending = (error: Error) => {
      for (const request of pending.values()) {
        request.reject(error);
      }
      pending.clear();
      port1.unref();
    };
    // The worker publishes physical loss; parent assertions only inspect its deadline.
    port1.on("message", (message: HeartbeatEvent) => {
      if (message === "parent-lost") {
        requestCliParentTermination();
      } else if (message && typeof message === "object" && message.type === "lost") {
        onLost(new Error(`${message.error}; restart the Gateway.`), message.lockPath);
      } else if (message && typeof message === "object" && message.type === "verified") {
        const request = pending.get(message.id);
        pending.delete(message.id);
        if (pending.size === 0) {
          port1.unref();
        }
        if (message.error) {
          request?.reject(new Error(message.error));
        } else {
          request?.resolve(message.current);
        }
      }
    });
    port1.unref();
    let termination: Promise<number> | undefined;
    const remainingUntilInspection = () => {
      const renewedAt = Atomics.load(lastBeat, 0);
      const age = now() - Number(renewedAt);
      return age < 0 ? 0 : 60_000 - age;
    };
    const inspect = () => {
      const remaining = remainingUntilInspection();
      if (remaining <= 0) {
        // The renewal owner may itself be stalled on host I/O. Do not repeat that I/O here.
        throw new Error(
          `Gateway state ownership renewal is overdue at ${rootPath}; retry after storage recovers.`,
        );
      }
      return remaining;
    };
    // Expired custody can recover through async filesystem I/O without blocking callers.
    const renewAsync = async () => {
      const renewalStartedAt = now();
      const stamp = new Date(renewalStartedAt);
      for (const lock of heldLocks) {
        try {
          const raw = locks[lock.lockPath];
          if (raw === undefined) {
            throw new Error("owner acquisition bytes were not registered");
          }
          const file = await fs.promises.open(lock.lockPath, "r+");
          try {
            const held = await file.stat({ bigint: true });
            const current = await fs.promises.lstat(lock.lockPath, { bigint: true });
            const bytes = Buffer.alloc(Buffer.byteLength(raw) + 1);
            const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
            const after = await fs.promises.lstat(lock.lockPath, { bigint: true });
            if (termination || !heldLocks.has(lock)) {
              continue;
            }
            if (
              !isGatewayStateOwnerLockSnapshotCurrent(
                held,
                current,
                raw,
                bytes.subarray(0, bytesRead).toString("utf8"),
              ) ||
              !after.isFile() ||
              after.dev !== held.dev ||
              after.ino !== held.ino ||
              (lock.lockPath === rootPath &&
                (held.dev !== rootIdentity.dev || held.ino !== rootIdentity.ino))
            ) {
              if (lock.lockPath !== rootPath) {
                continue;
              }
              throw new Error("owner lock was removed or replaced");
            }
            // Release can only race a touch of this retained inode, never its successor.
            await file.utimes(stamp, stamp);
          } finally {
            await file.close();
          }
        } catch (error) {
          if (lock.lockPath !== rootPath && hasErrnoCode(error, "ENOENT")) {
            continue;
          }
          throw error;
        }
      }
      if (!termination && heldLocks.size > 0) {
        Atomics.store(lastBeat, 0, BigInt(renewalStartedAt));
      }
    };
    let timer: ReturnType<typeof setTimeout>;
    let renewal: Promise<void> | undefined;
    const watch = () => {
      const remaining = remainingUntilInspection();
      if (remaining > 0) {
        timer = setTimeout(watch, remaining);
        timer.unref();
      } else {
        renewal ??= renewAsync().then(
          () => {
            renewal = undefined;
            if (!termination) {
              watch();
            }
          },
          (error: unknown) => {
            renewal = undefined;
            if (!termination) {
              onLost(
                new Error(
                  `Gateway state ownership is no longer current at ${rootPath}: ${coerceErrorMessage(error)}; restart the Gateway.`,
                ),
              );
            }
          },
        );
      }
    };
    watch();
    const stop = () => {
      if (!termination) {
        clearTimeout(timer);
        rejectPending(new Error("Gateway state ownership is no longer current"));
        port1.close();
        worker.ref();
        worker.postMessage("stop");
        termination = (async () => {
          if (!(await settlesWithin(closed.promise, RESPAWN_SIGNAL_FORCE_KILL_GRACE_MS))) {
            // A stuck worker may leak its lock fds on runtimes without an exit sweep.
            process.emitWarning(
              `Gateway state-owner heartbeat did not close within ${RESPAWN_SIGNAL_FORCE_KILL_GRACE_MS}ms; forcing termination. Lock file descriptors may remain open until process exit.`,
              { code: "GATEWAY_STATE_HEARTBEAT_CLOSE_TIMEOUT" },
            );
          }
          return worker.terminate();
        })();
      }
      return Promise.all([termination, renewal]).then(() => undefined);
    };
    const assertActive = () => {
      if (termination || worker.threadId === -1) {
        throw new Error("Gateway state ownership verification worker stopped");
      }
    };
    const paths = new Set(Object.keys(locks));
    return {
      worker,
      paths,
      register(lock: StateOwnerLock) {
        const raw = captureLock(lock);
        locks[lock.lockPath] = raw;
        worker.postMessage([lock.lockPath, raw]);
        paths.add(lock.lockPath);
      },
      inspect,
      assertActive,
      verify(lockPaths: string[]): Promise<boolean> {
        assertActive();
        const id = ++nextVerification;
        return new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject });
          port1.ref();
          try {
            worker.postMessage({ type: "verify", id, paths: lockPaths });
          } catch (error) {
            pending.delete(id);
            if (pending.size === 0) {
              port1.unref();
            }
            reject(toErrorObject(error, "Gateway state ownership verification failed"));
          }
        });
      },
      stop,
    };
  });
}
