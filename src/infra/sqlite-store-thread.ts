import { isMainThread as nodeIsMainThread } from "node:worker_threads";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/**
 * Storage code historically branched on `isMainThread` to tell the Gateway host from a
 * SQLite store worker. Stores now run their backends on the Gateway thread, so this live
 * binding reads false while a backend's synchronous code runs, preserving those branches.
 */
// eslint-disable-next-line import/no-mutable-exports -- live binding is the point.
export let isMainThread = nodeIsMainThread;

/** AsyncLocalStorage or an AsyncContext field: anything that can run code without its value. */
type HostOnlyContext = { exit<R>(run: () => R): R };

const hostOnlyContexts = resolveGlobalSingleton(
  Symbol.for("openclaw.sqliteStoreHostOnlyContexts"),
  () => new Set<HostOnlyContext>(),
);

/**
 * Host-side async-local state a store worker never saw (it ran in another isolate). Backends
 * now share the caller's async context, so they run outside these stores.
 */
export function registerSqliteStoreHostOnlyContext(storage: HostOnlyContext): void {
  hostOnlyContexts.add(storage);
}

/** Run a backend's synchronous section with store-worker semantics. */
export function runAsSqliteStoreBackend<T>(operation: () => T): T {
  const previous = isMainThread;
  isMainThread = false;
  try {
    let run = operation;
    for (const storage of hostOnlyContexts) {
      const inner = run;
      run = () => storage.exit(inner);
    }
    return run();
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
