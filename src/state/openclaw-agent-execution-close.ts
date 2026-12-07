import { collectSynchronousErrors } from "../infra/error-graph-internal.js";
import {
  createSqliteLifecycleAggregateError,
  throwSqliteLifecycleErrors,
} from "../infra/sqlite-lifecycle-errors.js";
import { sqliteReaderDatabasePathKey } from "../infra/sqlite-reader-lifecycle.js";
import {
  onSqliteWalCheckpoint,
  type SqliteWalCheckpointSnapshot,
} from "../infra/sqlite-wal-checkpoint.js";
import {
  SQLITE_WORKER_CLOSE_RECEIPT,
  type SqliteWorkerCloseReceipt,
  type SqliteWorkerPreparedBackend,
} from "../infra/sqlite-worker-contract.js";
import { agentDatabaseBorrowers } from "./openclaw-agent-db-borrower.js";
import { stopAgentDatabaseWalMaintenance } from "./openclaw-agent-db-close.js";
import type { OpenClawAgentDatabase } from "./openclaw-agent-db-contract.js";
import { closeOpenClawAgentDatabaseByPath } from "./openclaw-agent-db-lifecycle.js";
import type {
  AgentDatabaseFileExecutionIdentity,
  AgentDatabaseOperations,
} from "./openclaw-agent-execution-contract.js";

type AgentDatabaseExecutionCloseState = {
  database: OpenClawAgentDatabase | undefined;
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
      if (state.database) {
        await stopAgentDatabaseWalMaintenance(state.database);
      }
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
  database,
  identity,
  releasePreparations,
  closeDomain,
  releaseBorrow,
  releaseSharedBorrow,
}: AgentDatabaseExecutionCloseState & {
  releaseSharedBorrow: () => void;
}): SqliteWorkerCloseReceipt | undefined {
  let checkpoint: SqliteWalCheckpointSnapshot | undefined;
  const errors = collectSynchronousErrors(
    [
      ...releasePreparations,
      closeDomain,
      () => releaseBorrow?.(),
      () => {
        // The execution borrows the Gateway's one cached handle. Another borrower (a reader
        // or a sibling store) keeps it open; the idle timer closes it after the last release.
        if (!database || agentDatabaseBorrowers.borrowers.get(database.db)?.size) {
          return;
        }
        const closingPath = sqliteReaderDatabasePathKey(database.path);
        const stopObserving = onSqliteWalCheckpoint((observation) => {
          if (observation.databasePath === closingPath) {
            checkpoint = {
              health: observation.health,
              observedAtNs: observation.observedAtNs,
              lastCompletedAtNs: observation.lastCompletedAtNs,
            };
          }
        });
        try {
          closeOpenClawAgentDatabaseByPath(database.path, database.agentId);
        } finally {
          stopObserving();
        }
      },
      releaseSharedBorrow,
    ],
    (cleanup) => cleanup(),
  );
  throwSqliteLifecycleErrors(errors, "Agent database cleanup failed");
  // The backend's native custody ended here even when the shared handle stays open for
  // other borrowers (or was already closed by another owner); the cached handle keeps and
  // releases its own lease.
  if (identity) {
    return {
      identity: {
        key: `file:${identity.physicalIdentity}`,
        canonicalPath: identity.nativeLocation,
      },
      incarnation: identity.incarnation,
      ...(checkpoint ? { checkpoint } : {}),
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
