import { AsyncLocalStorage } from "node:async_hooks";
import { stat } from "node:fs/promises";
import { acquireSqliteDatabaseAdmissionTurn } from "../infra/sqlite-database-admission-turn.js";
import { resolveSqliteDatabaseFilePath } from "../infra/sqlite-database-admission.js";
import { startInProcessTask, type InProcessTask } from "../infra/sqlite-inprocess-task.js";
import { throwSqliteLifecycleErrors } from "../infra/sqlite-lifecycle-errors.js";
import { assertDatabaseFileIdentity } from "../infra/sqlite-worker-identity.js";
import { WorkerTaskError } from "../infra/worker-task-pool.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { prepareStateReadAdmission } from "./artifact-preserving-state-reads.js";
import {
  registerOpenClawStateDatabaseAsyncResource,
  registerOpenClawStateDatabaseLifecycleListener,
} from "./openclaw-state-db-cache.js";
import { closeRetainedOpenClawStateReadConnections } from "./openclaw-state-db-read-connection.js";
import { readOpenClawStateTask } from "./openclaw-state-read-task.js";
import type {
  OpenClawStateReadAuthority,
  OpenClawStateReadCommand,
  OpenClawStateReadLocation,
  OpenClawStateReadOutcome,
  OpenClawStateReadOptions,
  OpenClawStateReadRequest,
  OpenClawStateReadReply,
} from "./openclaw-state-read.types.js";
import type { OpenClawStateWorkerContext } from "./openclaw-state-worker-context.types.js";
import {
  hydrateOpenClawStateWorkerError,
  retainOpenClawStateWorkerErrorPayload,
} from "./openclaw-state-worker-error.js";

function decodeOpenClawStateReadReply(reply: OpenClawStateReadReply): OpenClawStateReadOutcome {
  if (reply.ok) {
    return { value: reply };
  }
  const error = new Error(reply.message);
  retainOpenClawStateWorkerErrorPayload(error, reply.error);
  return {
    error: hydrateOpenClawStateWorkerError(error, { includeOrdinary: true }),
    sourceAdmitted: reply.sourceAdmitted === true,
  };
}

/** Read connections live on the Gateway thread; close them with their database. */
function installReadConnectionCleanup(): void {
  resolveGlobalSingleton(Symbol.for("openclaw.stateReadConnectionCleanup"), () => {
    registerOpenClawStateDatabaseAsyncResource({
      phase: "after-resources",
      async close(identity) {
        closeRetainedOpenClawStateReadConnections(identity?.key);
      },
    });
    registerOpenClawStateDatabaseLifecycleListener((event) => {
      if (event.kind !== "opened" && event.identity) {
        closeRetainedOpenClawStateReadConnections(event.identity.key);
      }
    });
    return true;
  });
}

/** Release retained read connections; reads run on this thread, so nothing else is idle. */
export async function retireIdleOpenClawStateReadWorkers(_source?: unknown): Promise<boolean> {
  closeRetainedOpenClawStateReadConnections();
  return true;
}

/** Capture the read source before snapshot preparation yields. */
export function captureOpenClawStateReadSource(): Pick<StateReadSource, "createTransport" | "own"> {
  installReadConnectionCleanup();
  return new StateReadSource();
}

type ReadOperation = { close(): Promise<void> };

class StateReadSource {
  private readonly admitted = new Set<ReadOperation>();

  /** Adopts the producer's command; borrowed mutable inputs must be captured by that producer. */
  createTransport(
    command: OpenClawStateReadCommand,
    onChunk?: OpenClawStateReadOptions["onChunk"],
    onChunkAsync?: OpenClawStateReadOptions["onChunkAsync"],
    _awaitedOnly = false,
  ): Pick<StateReadTransport, "startValidateFresh" | "startRead" | "startClose"> {
    return new StateReadTransport(command, onChunk, onChunkAsync);
  }

  ownsAdmission(): boolean {
    return this.admitted.size > 0;
  }

  own(close: () => Promise<void>): () => void {
    const inContext = AsyncLocalStorage.snapshot();
    const operation: ReadOperation = { close: () => inContext(close) };
    this.admitted.add(operation);
    return () => {
      this.admitted.delete(operation);
    };
  }
}

type ReadTask = InProcessTask<OpenClawStateReadReply>;

// Cancellation, command bytes, and cleanup remain per read.
class StateReadTransport {
  private readonly tasks = new Set<ReadTask>();
  private closed = false;
  private closing: Promise<void> | undefined;
  private pendingChunks = 0;
  private chunksDrained: (() => void) | undefined;

  constructor(
    private readonly capturedCommand: OpenClawStateReadCommand,
    private readonly onChunk?: OpenClawStateReadOptions["onChunk"],
    private readonly onChunkAsync?: OpenClawStateReadOptions["onChunkAsync"],
  ) {}

  private async closeTask(task: ReadTask): Promise<void> {
    await task.close();
    this.tasks.delete(task);
  }

  private startRun(
    context: OpenClawStateWorkerContext,
    location: string,
    checkFreshAdmission: boolean,
    readCommand: OpenClawStateReadRequest["command"],
    authority: OpenClawStateReadAuthority,
    expectedIdentity?: string,
    snapshotRoot?: string,
  ) {
    const { onChunk, onChunkAsync } = this;
    let releaseAdmission: (() => void) | undefined;
    if (this.closed) {
      throw new WorkerTaskError("Shared-state read transport is closed", "unavailable");
    }
    const request: OpenClawStateReadRequest = {
      context: {
        databaseEngineSelection: context.databaseEngineSelection,
        environment: { ...context.environment },
        existingSchemaPath: context.existingSchemaPath,
        stateIntegrity: context.stateIntegrity,
        liveStateReads: context.liveStateReads,
      },
      databasePath: context.admission.databasePath,
      location,
      checkFreshAdmission,
      expectedIdentity,
      snapshotRoot,
      command: readCommand,
    };
    const prepareDispatch = async () => {
      const physicalLocation = resolveSqliteDatabaseFilePath(location);
      try {
        const turn = acquireSqliteDatabaseAdmissionTurn(physicalLocation, [], undefined, () =>
          authority.assertCurrent(),
        );
        if (turn) {
          releaseAdmission = await turn;
        }
        authority.assertCurrent();
        // Queue admission can outlive the captured file at this pathname.
        if (expectedIdentity !== undefined) {
          assertDatabaseFileIdentity(await stat(physicalLocation, { bigint: true }), {
            key: expectedIdentity,
          });
          authority.assertCurrent();
        }
        return request;
      } catch (error) {
        releaseAdmission?.();
        releaseAdmission = undefined;
        throw error;
      }
    };
    const task = startInProcessTask(
      readOpenClawStateTask,
      prepareStateReadAdmission(context.admission.databasePath, authority.signal, prepareDispatch),
      {
        signal: authority.signal,
        ...(onChunkAsync
          ? {
              onRequest: async (
                value: unknown,
                { signal: taskSignal }: { signal: AbortSignal },
              ) => {
                authority.assertCurrent();
                const signal = AbortSignal.any([authority.signal, taskSignal]);
                signal.throwIfAborted();
                this.pendingChunks += 1;
                try {
                  await onChunkAsync(value, signal);
                  signal.throwIfAborted();
                  authority.assertCurrent();
                  return { input: null, timeoutMs: 300_000 };
                } finally {
                  this.pendingChunks -= 1;
                  if (this.pendingChunks === 0) {
                    this.chunksDrained?.();
                  }
                }
              },
            }
          : onChunk
            ? {
                onRequestSync(value: unknown) {
                  authority.assertCurrent();
                  onChunk(value);
                  return { input: null, timeoutMs: 300_000 };
                },
              }
            : {}),
      },
    );
    this.tasks.add(task);
    const result = (async (): Promise<OpenClawStateReadOutcome> => {
      let outcome: OpenClawStateReadOutcome;
      try {
        outcome = decodeOpenClawStateReadReply(await task.result);
      } catch (error) {
        outcome = { error };
      }
      releaseAdmission?.();
      releaseAdmission = undefined;
      return outcome;
    })();
    return { task, result };
  }

  async startValidateFresh(
    context: OpenClawStateWorkerContext,
    authority: OpenClawStateReadAuthority,
  ): Promise<void> {
    const run = this.startRun(
      context,
      context.admission.databasePath,
      true,
      { type: "admit" },
      authority,
    );
    const read = await run.result;
    if ("error" in read) {
      throw read.error;
    }
    authority.assertCurrent();
    await this.closeTask(run.task);
  }

  async startRead(
    source: OpenClawStateReadLocation,
    authority: OpenClawStateReadAuthority,
  ): Promise<OpenClawStateReadOutcome> {
    return this.startRun(
      source.context,
      source.location,
      source.checkFreshAdmission,
      this.capturedCommand,
      authority,
      source.expectedIdentity,
      source.snapshotRoot,
    ).result;
  }

  startClose(): Promise<void> {
    this.closed = true;
    if (this.closing) {
      return this.closing;
    }
    this.closing = (async () => {
      const releases = await Promise.allSettled(
        [...this.tasks].map((task) => this.closeTask(task)),
      );
      if (this.pendingChunks > 0) {
        await new Promise<void>((resolve) => {
          this.chunksDrained = resolve;
        });
      }
      throwSqliteLifecycleErrors(
        releases.flatMap((release) => (release.status === "rejected" ? [release.reason] : [])),
        "Shared-state reader task cleanup failed",
      );
    })().finally(() => {
      this.chunksDrained = undefined;
      this.closing = undefined;
    });
    return this.closing;
  }
}
