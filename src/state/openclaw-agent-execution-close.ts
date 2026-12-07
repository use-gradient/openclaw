import { collectSynchronousErrors } from "../infra/error-graph-internal.js";
import {
  createSqliteLifecycleAggregateError,
  throwSqliteLifecycleErrors,
} from "../infra/sqlite-lifecycle-errors.js";
import {
  SQLITE_WORKER_CLOSE_RECEIPT,
  type SqliteWorkerCloseReceipt,
  type SqliteWorkerPreparedBackend,
} from "../infra/sqlite-worker-contract.js";
import type {
  AgentDatabaseFileExecutionIdentity,
  AgentDatabaseOperations,
} from "./openclaw-agent-execution-contract.js";

type AgentDatabaseExecutionCloseState = {
  identity: AgentDatabaseFileExecutionIdentity | undefined;
  releasePreparations: readonly (() => void)[];
  closeDomain: () => void;
  releaseBorrow: (() => void) | undefined;
};

/** Keep the native receipt and both cleanup modes with the same retirement owner. */
export function createAgentDatabaseExecutionCloser(
  capture: () => AgentDatabaseExecutionCloseState & {
    sharedBorrow: { release(): void; releaseAsync(): Promise<void> } | undefined;
  },
) {
  let receipt: SqliteWorkerCloseReceipt | undefined;
  return {
    [SQLITE_WORKER_CLOSE_RECEIPT]: () => receipt,
    closeAfterFailedOpen() {
      const { sharedBorrow, ...state } = capture();
      receipt = undefined;
      receipt = closeAgentDatabaseExecution({
        ...state,
        releaseSharedBorrow: () => sharedBorrow?.release(),
      });
    },
    async close() {
      const { sharedBorrow, ...state } = capture();
      receipt = undefined;
      const errors: unknown[] = [];
      try {
        receipt = closeAgentDatabaseExecution({
          ...state,
          releaseSharedBorrow: () => {},
        });
      } catch (error) {
        errors.push(error);
      }
      try {
        await sharedBorrow?.releaseAsync();
      } catch (error) {
        errors.push(error);
      }
      throwSqliteLifecycleErrors(errors, "Agent database cleanup failed");
    },
  };
}

function closeAgentDatabaseExecution({
  identity,
  releasePreparations,
  closeDomain,
  releaseBorrow,
  releaseSharedBorrow,
}: AgentDatabaseExecutionCloseState & {
  releaseSharedBorrow: () => void;
}): SqliteWorkerCloseReceipt | undefined {
  const errors = collectSynchronousErrors(
    [...releasePreparations, closeDomain, () => releaseBorrow?.(), releaseSharedBorrow],
    (cleanup) => cleanup(),
  );
  throwSqliteLifecycleErrors(errors, "Agent database cleanup failed");
  // The execution only borrowed the Gateway's cached handle: its custody ends with the release.
  // The handle cache alone closes the physical handle (idle timer, close-by-path, shutdown).
  if (identity) {
    return {
      identity: {
        key: `file:${identity.physicalIdentity}`,
        canonicalPath: identity.nativeLocation,
      },
      incarnation: identity.incarnation,
    };
  }
  return undefined;
}

/** Creation owns failed-open cleanup until the prepared native backend is handed off. */
export function prepareCreatedAgentDatabaseBackend(
  backend: SqliteWorkerPreparedBackend<AgentDatabaseOperations> & {
    closeAfterFailedOpen(): void;
  },
): SqliteWorkerPreparedBackend<AgentDatabaseOperations> {
  try {
    backend.execute({ type: "database.prepareWrite", input: undefined });
    backend.assertSettled?.();
    return backend;
  } catch (error) {
    try {
      backend.closeAfterFailedOpen();
    } catch (cleanupError) {
      throw createSqliteLifecycleAggregateError(
        [error, cleanupError],
        "Agent creation and cleanup failed",
        error,
      );
    }
    throw error;
  }
}
