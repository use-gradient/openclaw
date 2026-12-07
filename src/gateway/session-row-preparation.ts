import { AsyncLocalStorage } from "node:async_hooks";
import {
  getSessionActorStorageBinding,
  captureSessionActorStorageOwner,
} from "../config/sessions/session-actor-storage-binding.js";
import { captureSessionTranscriptStorageEnvironment } from "../config/sessions/transcript-target-binding.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getMainThreadTaskName, runWithMainThreadTask } from "../infra/main-thread-stall.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { getSessionRepositoryWorkspaceStore } from "../state/session-repository-workspaces.js";
import {
  privateSessionRowReadKey,
  readPreparedSessionRows,
  type PreparedPrivateSessionRepository,
  type SessionRowReadView,
} from "./session-row-prepared-read.js";
import { withBoundIncognitoSessionRows } from "./session-row-projection-read.js";
import {
  createIncognitoSessionRow,
  isCurrentGeneration,
  type Row,
  type Lookup,
} from "./session-row-projection-record.js";

/** Exact row reads: prepare selected rows (including private actor-backed rows), then consume. */
export function createSessionRowPreparation(
  prepareReadFacts: () => Promise<void> | undefined,
  inputEnv: NodeJS.ProcessEnv = process.env,
) {
  const env = captureSessionTranscriptStorageEnvironment(inputEnv);
  const inOwnerContext = AsyncLocalStorage.snapshot();
  let disposed = false;
  return {
    async withPreparedRows<T>(
      projection: SessionRowReadView & {
        isCurrent(row: Row): boolean;
        getPolicyConfig(): OpenClawConfig;
      },
      isActive: () => boolean,
      lookup: (query: Lookup) => Row | undefined,
      queries: (config: OpenClawConfig) => readonly Lookup[],
      prepareRows: (
        queries: readonly Lookup[],
        rows: readonly (Row | undefined)[],
      ) => Promise<void> | undefined,
      consume: (read: SessionRowReadView, queries: readonly Lookup[]) => T,
      prepareSelection?: () => Promise<void> | undefined,
    ): Promise<T> {
      const task = getMainThreadTaskName() ?? "gateway";
      const signal = getAsyncWorkSignal();
      const memory = getSessionActorStorageBinding({});
      const assertActive = () => {
        signal?.throwIfAborted();
        if (disposed || !isActive()) {
          throw new Error("Session row projection is no longer active");
        }
      };
      const prepareFacts = () => prepareReadFacts() ?? prepareSelection?.();
      let preparedQueries: readonly Lookup[] = [];
      let selectedRows: (Row | undefined)[] = [];
      let hasPrivateQueries = false;
      const privateRepositories = new Map<string, PreparedPrivateSessionRepository>();
      let privateSelections: Array<{ key: string; row: Row; workspaceId: string }> = [];
      let selectedConfig: OpenClawConfig | undefined;
      const selectRows = () => {
        const cfg = projection.state.cfg;
        if (selectedConfig !== cfg) {
          privateRepositories.clear();
          selectedConfig = cfg;
        }
        privateSelections = [];
        preparedQueries = queries(cfg);
        selectedRows = [];
        hasPrivateQueries = false;
        for (const query of preparedQueries) {
          const key = prepareSelection ? undefined : privateSessionRowReadKey(cfg, query);
          hasPrivateQueries ||= key !== undefined;
          const privateMemory = key
            ? captureSessionActorStorageOwner(
                { ...query, sessionKey: query.key, sessionActor: memory, env },
                { assertCurrent: assertActive, authorize: assertActive },
              )
            : undefined;
          const snapshot = privateMemory?.owner?.readSession(query.key, privateMemory.authority);
          const assertSessionCurrent = privateMemory?.owner?.captureSessionReadGuard(query.key);
          const row = privateMemory
            ? snapshot?.entry &&
              createIncognitoSessionRow({
                cfg,
                key: query.key,
                agentId: query.agentId,
                storePath: privateMemory.path,
                entry: snapshot.entry,
                membership: new Set(snapshot.members.map((member) => member.identityId)),
                source: {
                  identity: snapshot.version.epoch,
                  assertCurrent() {
                    assertActive();
                    assertSessionCurrent?.();
                    privateMemory.authority.assertCurrent();
                  },
                },
              })
            : inOwnerContext(() => lookup(query));
          selectedRows.push(row);
          if (key && row?.entry?.repositoryWorkspaceId) {
            privateSelections.push({ key, row, workspaceId: row.entry.repositoryWorkspaceId });
          }
        }
        if (privateRepositories.size) {
          const selectedPrivateKeys = new Set(privateSelections.map(({ key }) => key));
          for (const key of privateRepositories.keys()) {
            if (!selectedPrivateKeys.has(key)) {
              privateRepositories.delete(key);
            }
          }
        }
      };
      const prepareSelectedRows = () => {
        // These rows belong to this synchronous selection; every yield reselects them.
        let pending = inOwnerContext(() => prepareRows(preparedQueries, selectedRows));
        if (pending) {
          return pending;
        }
        for (const { key, row, workspaceId } of privateSelections) {
          const existing = privateRepositories.get(key);
          if (existing?.workspaceId === workspaceId && isCurrentGeneration(existing.row, row)) {
            continue;
          }
          const cfg = selectedConfig;
          pending = inOwnerContext(async () => {
            const repository = await getSessionRepositoryWorkspaceStore().prepare(workspaceId);
            assertActive();
            if (projection.state.cfg === cfg) {
              privateRepositories.set(key, { row, workspaceId, repository });
            }
          });
          break;
        }
        return pending;
      };
      const stalePrivatePreparation = Symbol("stale-private-row-preparation");
      const consumeRows = () => {
        const cfg = projection.state.cfg;
        const consumePrepared = (
          privateRows?: ReadonlyMap<string, Row | undefined>,
        ): ReturnType<typeof readPreparedSessionRows<T>> | typeof stalePrivatePreparation =>
          runWithMainThreadTask(
            task,
            () => {
              assertActive();
              if (projection.state.cfg !== cfg) {
                return stalePrivatePreparation;
              }
              return readPreparedSessionRows(
                projection,
                isActive,
                () => (hasPrivateQueries ? preparedQueries : []),
                (read) => consume(read, preparedQueries),
                privateRepositories,
                privateRows,
              );
            },
            "session-rows:consume",
          );
        return hasPrivateQueries
          ? withBoundIncognitoSessionRows(cfg, preparedQueries, consumePrepared, env)
          : consumePrepared();
      };
      const assertPublicationCurrent = () => {
        // Only actor-backed preparation retains resources past the synchronous consumer.
        if (!hasPrivateQueries) {
          return;
        }
        assertActive();
        if (projection.state.cfg !== selectedConfig) {
          throw new Error("Session row facts changed during cleanup");
        }
      };
      while (true) {
        assertActive();
        for (let pending = prepareFacts(); pending; pending = prepareFacts()) {
          await pending;
          assertActive();
        }
        runWithMainThreadTask(task, selectRows, "session-rows:select");
        const pending = runWithMainThreadTask(task, prepareSelectedRows, "session-rows:prepare");
        if (pending) {
          await pending;
          continue;
        }
        const result = await consumeRows();
        if (result === stalePrivatePreparation) {
          continue;
        }
        assertPublicationCurrent();
        return result;
      }
    },
    dispose() {
      disposed = true;
    },
  };
}
