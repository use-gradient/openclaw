import { isMainThread as nodeIsMainThread } from "node:worker_threads";

/**
 * Storage code historically branched on `isMainThread` to tell the Gateway host from a
 * SQLite store worker. Stores now run their backends on the Gateway thread, so this live
 * binding reads false while a backend's synchronous code runs, preserving those branches.
 */
// eslint-disable-next-line import/no-mutable-exports -- live binding is the point.
export let isMainThread = nodeIsMainThread;

/** Run a backend's synchronous section with store-worker semantics. */
export function runAsSqliteStoreBackend<T>(operation: () => T): T {
  const previous = isMainThread;
  isMainThread = false;
  try {
    return operation();
  } finally {
    isMainThread = previous;
  }
}

/** Host callbacks invoked from inside a backend (admission, commit observers) run as host. */
export function runAsSqliteStoreHost<T>(operation: () => T): T {
  const previous = isMainThread;
  isMainThread = nodeIsMainThread;
  try {
    return operation();
  } finally {
    isMainThread = previous;
  }
}

/**
 * True while a store backend runs on the Gateway thread. Host-visible publications made by
 * backend code were invisible across the old thread boundary; the host republishes them
 * from commit receipts, so backend-side emitters skip host listeners.
 */
export function inSqliteStoreBackend(): boolean {
  return nodeIsMainThread && !isMainThread;
}
