import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { SessionTranscriptRuntimeTarget } from "../../config/sessions/session-accessor.js";
import { projectExecutionSessionEntry } from "../../config/sessions/session-entry-projection.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import { resolveSessionPinnedHarnessId } from "../../sessions/agent-harness-session-key.js";
import {
  captureSessionTarget,
  getCurrentSessionControllerOwner,
} from "../../sessions/session-controller.lifecycle.js";
import {
  resolveSessionControllerOperationForSignal,
  getSessionControllerOperation,
  getSessionControllerEntryForOperation,
} from "../../sessions/session-controller.state.js";
import { runWithAsyncWorkResources } from "../../shared/async-work-resources.js";
import { resolveUserPath } from "../../utils.js";
import { resolveAgentDir, resolveSessionAgentIds } from "../agent-scope.js";
import { CLI_ONLY_RUNTIME_MESSAGE } from "../cli-only-runtime.js";
import { retainAgentHarnessCompactionSource } from "../harness/host-source-authority.js";
import { resolveAgentRunSessionTarget } from "../run-session-target.js";
import type { SandboxContext } from "../sandbox/types.js";
import { beginForegroundSessionMaintenance } from "../session-maintenance/coordinator.js";
import { prepareSessionPlacementSandbox } from "../session-placement-admission.js";
import { buildCompactionFailureResult } from "./compact-reasons.js";
import {
  runForegroundCompactionWork,
  withQueuedCompactionTurn,
} from "./compact.foreground-work.js";
import { compactNativeCliSession } from "./compact.js";
import { attachManualCompactionRun } from "./compact.manual-run.js";
import {
  createQueuedCompactionAbortedResult,
  runPrimaryNativeCompactionInLanes,
  withQueuedCompactionCancellationResult,
} from "./compact.queued-execution.js";
import type {
  CompactEmbeddedAgentSessionParams,
  QueuedCompactionHostOptions,
} from "./compact.types.js";
import { resolveCompactionRuntimeSelection } from "./compaction-runtime-preparation.js";
import type { acceptCompactionSuccessor } from "./compaction-successor.js";
import type { EmbeddedAgentCompactResult } from "./types.js";

type QueuedCompactionParams = CompactEmbeddedAgentSessionParams & {
  sessionTarget: SessionTranscriptRuntimeTarget;
  sandbox?: SandboxContext | null;
};

const manualCompactionActiveRunFailure = (): EmbeddedAgentCompactResult => ({
  ok: false,
  compacted: false,
  reason: "manual compaction unavailable while another embedded run is active",
  failure: { reason: "active_run" },
});

function assertQueuedCompactionPreparationActive(
  params: CompactEmbeddedAgentSessionParams,
  host: QueuedCompactionHostOptions,
): void {
  // Preparation runs outside the execution queue. Revalidate after each await
  // so a cancelled or replaced owner cannot continue expensive setup.
  params.abortSignal?.throwIfAborted();
  host.assertActive?.();
}

/**
 * Compacts a session with lane queueing (session lane + global lane).
 * Use this from outside a lane context. If already inside a lane, use
 * `compactEmbeddedAgentSessionDirect` to avoid deadlocks.
 */
export async function compactQueuedEmbeddedAgentSession(
  input: CompactEmbeddedAgentSessionParams,
  options: QueuedCompactionHostOptions,
): Promise<EmbeddedAgentCompactResult> {
  const ambient = getCurrentSessionControllerOwner();
  const sourceOperation =
    options.replyOperation ??
    resolveSessionControllerOperationForSignal(input.abortSignal) ??
    (ambient && ambient.key === input.sessionKey && ambient.hasOwnedSessionId(input.sessionId)
      ? ambient
      : undefined);
  return await runWithAsyncWorkResources(async (onAcquired) => {
    const releaseSource = retainAgentHarnessCompactionSource(options.sourceAuthority);
    onAcquired({ release: releaseSource, releaseBeforeResultWhenIdle: true });
    const sourceAuthority = options.sourceAuthority;
    const assertHostActive = options.assertActive;
    const host = {
      ...options,
      assertActive: composeSessionSourceAssertion([assertHostActive, sourceAuthority.assertActive]),
    };
    const signals = [input.abortSignal, sourceAuthority.operatorAuthority?.signal].filter(
      (signal): signal is AbortSignal => signal !== undefined,
    );
    const params = {
      ...input,
      ...(signals.length > 0 ? { abortSignal: AbortSignal.any(signals) } : {}),
    };
    const contextEngineAgentId =
      normalizeOptionalString(params.contextEngineAgentId) ??
      normalizeOptionalString(params.agentId);
    const runtimeTarget =
      host.preparedSession?.sessionTarget ??
      (await resolveAgentRunSessionTarget({
        ...params,
        missingSessionKey: "resolve-existing",
      }));
    // Turns and Stop select a session by the caller's store scope; the runtime target is only
    // the storage address. Admitting under the address made a second controller entry Stop missed.
    const controllerStorePath = params.sessionTarget?.storePath ?? runtimeTarget.storePath;
    if (
      params.trigger === "manual" &&
      !sourceOperation &&
      getSessionControllerOperation(
        runtimeTarget.sessionKey,
        captureSessionTarget({
          storeScope: controllerStorePath,
          sessionKey: runtimeTarget.sessionKey,
          agentId: runtimeTarget.agentId,
          incarnation: runtimeTarget.sessionId,
        }),
      )
    ) {
      return manualCompactionActiveRunFailure();
    }
    return await withQueuedCompactionCancellationResult(params, () =>
      withQueuedCompactionTurn(
        {
          ...runtimeTarget,
          storePath: controllerStorePath,
          replyOperation: sourceOperation,
          abortSignal: params.abortSignal,
          requester: options.requester,
        },
        async (operation, operationSignal, onSettled) => {
          host.replyOperation = operation;
          // A committed compaction cannot be stopped, so a later Stop never reports it as stopped.
          // A borrowed chat turn stays stoppable for the rest of its reply.
          host.onTranscriptCommitted = () => {
            if (!sourceOperation) {
              operation?.freezeAbort();
            }
          };
          const onCommitted = host.onCommitted;
          host.onCommitted = (accepted) => {
            operation?.updateSessionId(accepted.sessionId);
            host.onTranscriptCommitted?.();
            onCommitted?.(accepted);
          };
          const releaseForeground =
            params.trigger === "manual"
              ? await beginForegroundSessionMaintenance(runtimeTarget.sessionKey)
              : undefined;
          if (releaseForeground) {
            onSettled(releaseForeground);
          }
          // Resolve the storage address first, then freeze its owner before runtime/plugin awaits.
          const entry =
            host.preparedSession?.entry ??
            (await readSessionEntryReadOnlyInWorker(
              { ...runtimeTarget, readConsistency: "latest" },
              () => {
                operationSignal.throwIfAborted();
                assertQueuedCompactionPreparationActive(params, host);
              },
            ));
          operationSignal.throwIfAborted();
          assertQueuedCompactionPreparationActive(params, host);
          const expectedEntry = {
            sessionId: runtimeTarget.sessionId,
            lifecycleRevision: entry?.lifecycleRevision,
            activeWriterRunId: entry?.activeWriterRunId,
          };
          const resolvedParams = {
            ...params,
            abortSignal: params.abortSignal
              ? AbortSignal.any([operationSignal, params.abortSignal])
              : operationSignal,
            sessionEntry: entry ? projectExecutionSessionEntry(entry) : undefined,
            agentHarnessId: resolveSessionPinnedHarnessId(entry) ?? params.agentHarnessId,
            modelSelectionLocked: entry?.modelSelectionLocked ?? params.modelSelectionLocked,
            agentId: runtimeTarget.agentId,
            sessionId: runtimeTarget.sessionId,
            sessionKey: runtimeTarget.sessionKey,
            sessionTarget: runtimeTarget,
            sessionFile: runtimeTarget.sessionKey,
            spawnedBy: normalizeOptionalString(params.spawnedBy) ?? entry?.spawnedBy,
            contextEngineAgentId,
          };
          let activeParams = resolvedParams;
          if (resolvedParams.trigger === "manual") {
            // The native compactor borrows this turn and must not overlap its attached writer.
            const attachment = operation
              ? getSessionControllerEntryForOperation(operation).attachment
              : undefined;
            if (attachment && "handle" in attachment) {
              return manualCompactionActiveRunFailure();
            }
            activeParams = {
              ...resolvedParams,
              abortSignal: attachManualCompactionRun(resolvedParams, operation, onSettled),
            };
          }
          return await withQueuedCompactionCancellationResult(activeParams, () =>
            compactEmbeddedAgentSessionImpl(activeParams, expectedEntry, host),
          );
        },
      ),
    );
  });
}

async function compactEmbeddedAgentSessionImpl(
  inputParams: QueuedCompactionParams,
  expectedEntry: Parameters<typeof acceptCompactionSuccessor>[0]["expectedEntry"],
  sourceHost: QueuedCompactionHostOptions,
): Promise<EmbeddedAgentCompactResult> {
  return await runForegroundCompactionWork(async () => {
    if (inputParams.abortSignal?.aborted) {
      return createQueuedCompactionAbortedResult();
    }
    sourceHost.assertActive?.();
    const runtimeTarget = inputParams.sessionTarget;
    const agentIds = resolveSessionAgentIds({
      sessionKey: runtimeTarget.sessionKey,
      config: inputParams.config,
      agentId: runtimeTarget.agentId,
    });
    const initialAgentDir =
      inputParams.agentDir ?? resolveAgentDir(inputParams.config ?? {}, agentIds.sessionAgentId);
    const resolvedWorkspaceDir = resolveUserPath(inputParams.workspaceDir);
    using placement =
      inputParams.sandbox === undefined
        ? await prepareSessionPlacementSandbox({
            agentId: runtimeTarget.agentId,
            config: inputParams.config,
            sessionId: runtimeTarget.sessionId,
            sessionKey: runtimeTarget.sessionKey,
            workspaceDir: resolvedWorkspaceDir,
          })
        : null;
    const assertActive = composeSessionSourceAssertion(
      [sourceHost.assertActive],
      (assertSource) => {
        assertSource();
        placement?.assertCurrent();
      },
    );
    const host = {
      ...sourceHost,
      assertActive,
      sourceAuthority: {
        ...sourceHost.sourceAuthority,
        assertActive: composeSessionSourceAssertion([
          sourceHost.sourceAuthority.assertActive,
          assertActive,
        ]),
      },
    };
    assertQueuedCompactionPreparationActive(inputParams, host);
    const requestedSelection = {
      ...inputParams,
      modelId: inputParams.model,
      boundHarnessRuntime: inputParams.agentHarnessId,
      preparedRuntimePlan: inputParams.runtimePlan,
      selectedHarnessRuntime: resolveSessionPinnedHarnessId(inputParams.sessionEntry),
    };
    const runtimeSelection = resolveCompactionRuntimeSelection(requestedSelection);
    // Native control operations reuse the backend's existing authenticated session.
    // Run them before generic model preparation so subscription-only CLI sessions do
    // not incorrectly require an OpenClaw model API credential.
    const nativeCliResult = await compactNativeCliSession({
      runtime: runtimeSelection.selectedHarnessRuntime,
      replyOperation: host.replyOperation,
      compactParams: {
        ...inputParams,
        agentDir: initialAgentDir,
        workspaceDir: resolvedWorkspaceDir,
      },
      runControlOperation: (run) =>
        runPrimaryNativeCompactionInLanes(inputParams, expectedEntry, host, run),
    });
    if (nativeCliResult) {
      return nativeCliResult;
    }
    // Only a CLI backend's native compaction remains; the built-in compactor was removed.
    return buildCompactionFailureResult(CLI_ONLY_RUNTIME_MESSAGE);
  });
}
