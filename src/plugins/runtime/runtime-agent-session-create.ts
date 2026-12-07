import { isDeepStrictEqual } from "node:util";
import {
  deleteSessionEntryLifecycle,
  patchSessionEntryCore as patchAccessorSessionEntry,
  rollbackAgentHarnessSessionEntryLifecycle,
  rollbackPluginOwnedSessionEntryLifecycle,
} from "../../config/sessions/session-accessor.js";
import { captureMemoryExactSessionReader } from "../../config/sessions/session-accessor.memory-exact-read.js";
import { retainPreparedSessionEntryPredicate } from "../../config/sessions/session-accessor.sqlite-entry-cache-publication-state.js";
import { resolveSqliteSessionKey } from "../../config/sessions/session-accessor.sqlite-scope-helpers.js";
import { captureSessionActorStorageOwner } from "../../config/sessions/session-actor-storage-binding.js";
import {
  readSessionEntryReadOnlyInWorker,
  withSessionEntryReadOnlyInWorker,
} from "../../config/sessions/session-entry-read-runtime.js";
import { sessionEntryCommitGuardOptions } from "../../config/sessions/session-source-authority.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { copyMutableSessionEntry } from "../../plugin-sdk/session-store-runtime-internal.js";
import {
  isSessionControllerWorkActive,
  runSessionMutation,
} from "../../sessions/session-controller.lifecycle.js";
import {
  captureSessionInitializationOwner,
  createSessionInitialization,
} from "../../sessions/session-initialization.js";
import { getPluginRuntimeGatewayRequestScope } from "./gateway-request-scope.js";
import type { PluginRuntime } from "./types.js";

export async function createRuntimeSessionEntry(
  params: Parameters<PluginRuntime["agent"]["session"]["createSessionEntry"]>[0],
): Promise<Awaited<ReturnType<PluginRuntime["agent"]["session"]["createSessionEntry"]>>> {
  const creationOwner = captureSessionInitializationOwner(
    "agentHarnessId" in params.initialEntry ? params.initialEntry.agentHarnessId : undefined,
  );
  const source = captureSessionActorStorageOwner(
    { sessionKey: params.key, agentId: params.agentId },
    { assertCurrent: creationOwner.assertCurrent, authorize: creationOwner.assertCurrent },
  );
  // Session creation stays behind the canonical Gateway lifecycle boundary while
  // keeping that heavier runtime out of plugin discovery and cold startup.
  const [
    { createGatewaySession },
    { resolveGatewaySessionStoreTargetInWorker },
    { resolveSandboxedSessionCreation },
  ] = await Promise.all([
    import("../../gateway/session-create-service.js"),
    import("../../gateway/session-utils-store-worker.js"),
    import("../../gateway/operator-session-run.js"),
  ]);
  creationOwner.assertCurrent();
  const requiredCreation = resolveSandboxedSessionCreation(
    getPluginRuntimeGatewayRequestScope()?.client,
    params.cfg,
  );
  type CreatedContext = Parameters<
    NonNullable<Parameters<typeof createGatewaySession>[0]["afterCreate"]>
  >[0];
  const target = source
    ? {
        agentId: source.agentId,
        canonicalKey: resolveSqliteSessionKey(params.key, source.agentId),
        storeKeys: [resolveSqliteSessionKey(params.key, source.agentId)],
        storePath: source.path,
      }
    : await resolveGatewaySessionStoreTargetInWorker({
        cfg: params.cfg,
        key: params.key,
        assertActive: creationOwner.assertCurrent,
        ...(params.agentId !== undefined ? { agentId: params.agentId } : {}),
      });
  const cliInitial = "cliBackendId" in params.initialEntry ? params.initialEntry : undefined;
  const harnessInitial = "agentHarnessId" in params.initialEntry ? params.initialEntry : undefined;
  const initializesAfterCreate = Boolean(params.afterCreate);
  const identities = new Set([target.canonicalKey, ...target.storeKeys]);
  const create = () =>
    runSessionMutation({
      diagnosticLabel: "plugin-create",
      scope: target.storePath,
      identities,
      prepare: async () => {
        // Activate the mutation fence before checking admission state. New work
        // then queues, while pre-existing work makes creation fail without interruption.
        if (isSessionControllerWorkActive(target.storePath, identities)) {
          throw new Error(
            `Session "${target.canonicalKey}" is still active; retry creation later.`,
          );
        }
      },
      run: async () => {
        creationOwner.assertCurrent();
        const afterCreate = params.afterCreate;
        let initialization: ReturnType<typeof createSessionInitialization> | undefined;
        let initializationReceipt:
          | ReturnType<typeof retainPreparedSessionEntryPredicate>
          | undefined;
        let initializationEntry: SessionEntry | undefined;
        let callbackContext: CreatedContext | undefined;
        let finalEntryPatch: { pluginExtensions: SessionEntry["pluginExtensions"] } | undefined;
        let rollbackExpectedEntry: SessionEntry | undefined;
        const runAfterCreate = async (context: CreatedContext): Promise<void> => {
          callbackContext = context;
          rollbackExpectedEntry = structuredClone(callbackContext.entry);
          const captured = callbackContext;
          const expected = rollbackExpectedEntry;
          const memory = captureMemoryExactSessionReader({
            sessionKey: captured.key,
            storePath: captured.storePath,
          });
          if (!memory) {
            await withSessionEntryReadOnlyInWorker(
              {
                sessionKey: captured.key,
                agentId: captured.agentId,
                storePath: captured.storePath,
              },
              creationOwner.assertCurrent,
              async (read, owner) => {
                if (!read.ok) {
                  throw read.error;
                }
                if (!isDeepStrictEqual(read.value, expected) || !owner.source) {
                  throw new Error(`Session initialization owner changed: ${captured.key}`);
                }
                initializationEntry = read.value;
                initializationReceipt = retainPreparedSessionEntryPredicate({
                  databaseIdentity: `file:${owner.source.databaseIdentity}`,
                  sessionKey: captured.key,
                  entry: expected,
                  matches: (_before, after) => {
                    initializationEntry = after;
                    return after === undefined || isDeepStrictEqual(after, expected);
                  },
                });
              },
            );
          }
          initialization = createSessionInitialization(
            {
              storePath: captured.storePath,
              sessionKey: captured.key,
              sessionId: expected.sessionId,
              lifecycleRevision: expected.lifecycleRevision,
            },
            (phase, deleted) => {
              if (phase === "rollback") {
                creationOwner.assertRollbackCurrent();
              } else {
                creationOwner.assertCurrent();
              }
              // This synchronous guard also runs immediately before external policy injection.
              const current = memory ? memory.read(captured.key) : initializationEntry;
              if (!memory && !initializationReceipt?.isCurrent()) {
                throw new Error(`Session initialization owner changed: ${captured.key}`);
              }
              const matches = memory ? isDeepStrictEqual(current, expected) : true;
              if (
                deleted
                  ? current !== undefined
                  : current?.initializationPending !== true || !matches
              ) {
                throw new Error(`Session initialization owner changed: ${captured.key}`);
              }
            },
            { config: params.cfg, agentId: captured.agentId, entry: expected },
            creationOwner,
          );
          initialization.handle.assertCurrent();
          if (!afterCreate) {
            return;
          }
          const finalPatch = await afterCreate({
            key: callbackContext.key,
            agentId: callbackContext.agentId,
            sessionId: callbackContext.entry.sessionId,
            entry: structuredClone(callbackContext.entry),
            initialization: initialization.handle,
          });
          initialization.handle.assertCurrent();
          if (finalPatch !== undefined) {
            const patchKeys = Object.keys(finalPatch);
            if (patchKeys.length !== 1 || patchKeys[0] !== "pluginExtensions") {
              throw new Error("session creation final patch may only contain pluginExtensions");
            }
            finalEntryPatch = structuredClone(finalPatch);
          }
        };
        try {
          const matchingEntry =
            params.recoverMatchingInitialEntry === true
              ? await readSessionEntryReadOnlyInWorker({
                  sessionKey: target.canonicalKey,
                  storePath: target.storePath,
                  readConsistency: "latest",
                })
              : undefined;
          let recovered = false;
          let created: { key: string; agentId: string; entry: SessionEntry };
          if (matchingEntry) {
            const expectedSpawnedCwd = params.spawnedCwd?.trim() || undefined;
            const expectedSessionRoot = params.sessionRoot?.trim() || undefined;
            const expectedExecNode = params.execNode?.trim() || undefined;
            const expectedExecCwd = params.execCwd?.trim() || undefined;
            const initialEntryMatches =
              matchingEntry.initializationPending === true &&
              matchingEntry.agentHarnessId === harnessInitial?.agentHarnessId &&
              matchingEntry.pluginOwnerId === cliInitial?.pluginOwnerId &&
              matchingEntry.modelSelectionLocked === params.initialEntry.modelSelectionLocked &&
              (!cliInitial ||
                (matchingEntry.providerOverride === cliInitial.cliBackendId &&
                  matchingEntry.modelOverride === cliInitial.model &&
                  isDeepStrictEqual(
                    matchingEntry.cliSessionBindings?.[cliInitial.cliBackendId],
                    cliInitial.cliSessionBinding,
                  ))) &&
              matchingEntry.spawnedCwd === expectedSpawnedCwd &&
              matchingEntry.sessionRoot === expectedSessionRoot &&
              matchingEntry.permissionMode === params.permissionMode &&
              matchingEntry.execNode === expectedExecNode &&
              matchingEntry.execCwd === expectedExecCwd &&
              isDeepStrictEqual(
                matchingEntry.pluginExtensions,
                params.initialEntry.pluginExtensions,
              );
            if (!initialEntryMatches) {
              throw new Error(
                `Session "${target.canonicalKey}" does not match its trusted recovery state.`,
              );
            }
            if (!afterCreate) {
              throw new Error("session creation recovery requires an initializer");
            }
            recovered = true;
            created = {
              key: target.canonicalKey,
              agentId: target.agentId,
              entry: matchingEntry,
            };
            await runAfterCreate({
              ...created,
              storePath: target.storePath,
              isNew: false,
            });
          } else {
            const result = await createGatewaySession({
              cfg: params.cfg,
              operatorRoleActor: requiredCreation ? undefined : { kind: "system" },
              requestingOperatorProfileId: requiredCreation?.actor?.id,
              key: target.canonicalKey,
              ...(source ? { incognito: true } : {}),
              ...(params.agentId !== undefined ? { agentId: params.agentId } : {}),
              ...(params.label !== undefined ? { label: params.label } : {}),
              ...(params.displayName !== undefined ? { displayName: params.displayName } : {}),
              ...(params.spawnedCwd !== undefined ? { spawnedCwd: params.spawnedCwd } : {}),
              ...(params.sessionRoot !== undefined ? { sessionRoot: params.sessionRoot } : {}),
              ...(params.permissionMode !== undefined
                ? { permissionMode: params.permissionMode }
                : {}),
              ...(params.execNode !== undefined ? { execNode: params.execNode } : {}),
              ...(params.execCwd !== undefined ? { execCwd: params.execCwd } : {}),
              initialEntry: {
                color: params.initialEntry.color,
                ...(harnessInitial ? { agentHarnessId: harnessInitial.agentHarnessId } : {}),
                ...(cliInitial
                  ? {
                      pluginOwnerId: cliInitial.pluginOwnerId,
                      providerOverride: cliInitial.cliBackendId,
                      modelOverride: cliInitial.model,
                      modelOverrideRouteResolution: "resolved",
                      cliSessionBindings: {
                        [cliInitial.cliBackendId]: cliInitial.cliSessionBinding,
                      },
                    }
                  : {}),
                ...(params.initialEntry.modelSelectionLocked === true
                  ? { modelSelectionLocked: true }
                  : {}),
                ...(params.initialEntry.pluginExtensions
                  ? { pluginExtensions: params.initialEntry.pluginExtensions }
                  : {}),
                ...(initializesAfterCreate ? { initializationPending: true } : {}),
              },
              ...(harnessInitial
                ? { authorizedAgentHarnessId: harnessInitial.agentHarnessId }
                : {}),
              ...(cliInitial?.pluginOwnerId
                ? { authorizedPluginId: cliInitial.pluginOwnerId }
                : {}),
              creation: requiredCreation ?? {
                via: "plugin",
                actor: {
                  type: "system",
                  ...(cliInitial?.pluginOwnerId ? { id: cliInitial.pluginOwnerId } : {}),
                },
              },
              commandSource: "plugin-runtime",
              ...(initializesAfterCreate ? { afterCreate: runAfterCreate } : {}),
            });
            if (!result.ok) {
              throw new Error(result.error.message);
            }
            if (result.postCommit.status === "failed") {
              // Plugin initialization owns guarded rollback and recovery. Do not
              // finalize an initializationPending row whose callback failed.
              throw result.postCommit.error;
            }
            created = result;
          }
          if (recovered && !finalEntryPatch) {
            throw new Error("session creation recovery requires a final patch");
          }
          let finalEntry = created.entry;
          if (initializesAfterCreate) {
            const patch: Partial<SessionEntry> = {
              ...finalEntryPatch,
              initializationPending: undefined,
            };
            const expectedEntry = rollbackExpectedEntry;
            if (!callbackContext || !expectedEntry) {
              throw new Error("session creation final patch is missing its created entry");
            }
            const createdContext = callbackContext;
            const finalized = await patchAccessorSessionEntry(
              {
                sessionKey: createdContext.key,
                storePath: createdContext.storePath,
              },
              (currentEntry) => {
                if (JSON.stringify(currentEntry) !== JSON.stringify(expectedEntry)) {
                  throw new Error(
                    `created session ${createdContext.key} changed before finalization`,
                  );
                }
                return patch;
              },
              {
                preserveActivity: true,
                requireWriteSuccess: true,
                ...sessionEntryCommitGuardOptions(creationOwner.assertCurrent),
              },
            );
            if (!finalized) {
              throw new Error(
                `created session ${createdContext.key} disappeared before finalization`,
              );
            }
            finalEntry = finalized;
            // Readiness COMMIT seals creation authority, even if its publication throws.
            initialization?.close();
          }
          return {
            key: created.key,
            agentId: created.agentId,
            sessionId: finalEntry.sessionId,
            entry: copyMutableSessionEntry(finalEntry),
          };
        } catch (error) {
          if (!callbackContext) {
            throw error;
          }
          const current = await readSessionEntryReadOnlyInWorker({
            sessionKey: callbackContext.key,
            storePath: callbackContext.storePath,
            readConsistency: "latest",
          });
          if (
            current?.sessionId === callbackContext.entry.sessionId &&
            current.lifecycleRevision === callbackContext.entry.lifecycleRevision &&
            current.initializationPending !== true
          ) {
            throw error;
          }
          try {
            // Delete only the untouched row created for this callback. A concurrent
            // claimant changes the snapshot and must survive failed initialization.
            const expectedEntry = rollbackExpectedEntry ?? callbackContext.entry;
            const rollbackParams = {
              agentId: callbackContext.agentId,
              archiveTranscript: true,
              expectedEntry,
              expectedSessionId: callbackContext.entry.sessionId,
              expectedUpdatedAt: expectedEntry.updatedAt,
              storePath: callbackContext.storePath,
              target: {
                canonicalKey: callbackContext.key,
                storeKeys: [callbackContext.key],
              },
            };
            // Locked rows require owner-specific rollback capabilities. Unlocked
            // initializers stay on the ordinary guarded lifecycle deletion path.
            const rollback = async () =>
              expectedEntry.modelSelectionLocked === true
                ? expectedEntry.agentHarnessId
                  ? await rollbackAgentHarnessSessionEntryLifecycle(rollbackParams)
                  : await rollbackPluginOwnedSessionEntryLifecycle({
                      ...rollbackParams,
                      expectedPluginOwnerId: cliInitial?.pluginOwnerId ?? "",
                    })
                : await deleteSessionEntryLifecycle(rollbackParams);
            const rolledBack = initialization
              ? await initialization.rollback(rollback)
              : await rollback();
            if (!rolledBack.deleted) {
              throw new Error(`created session ${callbackContext.key} changed before rollback`, {
                cause: error,
              });
            }
          } catch (rollbackError) {
            throw new AggregateError(
              [error, rollbackError],
              `Session initialization failed and guarded rollback did not complete for ${callbackContext.key}.`,
              { cause: rollbackError },
            );
          }
          throw error;
        } finally {
          initialization?.close();
          initializationReceipt?.release();
        }
      },
    });
  return await create();
}
