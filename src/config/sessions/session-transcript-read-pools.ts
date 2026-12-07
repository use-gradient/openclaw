import {
  UsageCostWorkerReplyError,
  type UsageCostWorkerDatabase,
  type UsageCostWorkerInput,
  type UsageCostWorkerReply,
} from "../../infra/session-cost-usage-worker.types.js";
import { createInProcessTaskPool } from "../../infra/sqlite-inprocess-task.js";
import {
  closeSessionTranscriptTaskResource,
  releaseSessionTranscriptTaskResources,
  runSessionTranscriptTask,
} from "./session-transcript-task.js";
import type {
  SessionHistoryWorkerInput,
  SessionTranscriptWorkerInput,
  SessionTranscriptWorkerReply,
} from "./session-transcript-worker.types.js";

/** Transcript reads run on the Gateway thread; lanes keep their admission bookkeeping. */
export function createSessionTranscriptTaskPool<Input, Output>(
  onRotationComplete?: () => void,
  validateResult?: (value: Output) => void,
) {
  const pool = createInProcessTaskPool<Input, Output>(
    // SAFETY: Each lane narrows the shared transcript handler to its request family.
    runSessionTranscriptTask as unknown as Parameters<
      typeof createInProcessTaskPool<Input, Output>
    >[0],
    {
      closeResource: closeSessionTranscriptTaskResource,
      releaseRetainedResources: () => {
        releaseSessionTranscriptTaskResources();
        onRotationComplete?.();
      },
      validateResult,
    },
  );
  return { ...pool, canCloseNativeResources: () => true };
}

export function createSessionTranscriptHistoryPool(
  _maxWorkers?: number | (() => number),
  onRotationComplete?: () => void,
) {
  return createSessionTranscriptTaskPool<
    SessionHistoryWorkerInput,
    SessionTranscriptWorkerReply<SessionHistoryWorkerInput["kind"]>
  >(onRotationComplete);
}

export function createSessionHistoryLanePool(onRotationComplete: () => void) {
  return createSessionTranscriptHistoryPool(undefined, onRotationComplete);
}

export function createUsageCostPool(
  _kind: "read" | "refresh",
  onRotationComplete: () => void,
  onDatabasesClosed: (databases: readonly UsageCostWorkerDatabase[]) => void,
) {
  return createSessionTranscriptTaskPool<UsageCostWorkerInput, UsageCostWorkerReply>(
    onRotationComplete,
    (reply) => {
      if (!reply.ok) {
        throw new UsageCostWorkerReplyError(reply.error);
      }
      onDatabasesClosed(reply.closedDatabases);
    },
  );
}

export function createSessionTranscriptReadTaskPool<Input extends SessionTranscriptWorkerInput>(
  onRotationComplete?: () => void,
) {
  return createSessionTranscriptTaskPool<Input, SessionTranscriptWorkerReply<Input["kind"]>>(
    onRotationComplete,
  );
}

export type SessionDatabaseWorkerLane = {
  name: string;
  pool: { rotate: () => Promise<void> };
  native: boolean;
  pending: number;
  idleTimer?: NodeJS.Timeout;
  idleSince?: number;
  idleCleanupListener?: Disposable;
  rotation?: Promise<void>;
};

export type SessionCostWorkerLane = SessionDatabaseWorkerLane & {
  pool: ReturnType<typeof createUsageCostPool>;
};

export type SessionHistoryWorkerLane = SessionDatabaseWorkerLane & {
  pool: ReturnType<typeof createSessionTranscriptHistoryPool>;
};
