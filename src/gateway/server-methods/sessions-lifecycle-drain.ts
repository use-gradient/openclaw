import { type ErrorShape } from "../../../packages/gateway-protocol/src/index.js";
import { createAgentRunDirectAbortError } from "../../agents/run-termination.js";
import { withTimeout } from "../../infra/fs-safe.js";
import {
  captureSessionTarget,
  closeSessionControllerAdmission,
  hasSessionControllerQueuedWork,
  isCompetingSessionControllerWorkActive,
  runSessionMutation,
  startSessionControllerInterruption,
  SESSION_CONTROLLER_DRAIN_TIMEOUT_MS,
} from "../../sessions/session-controller.lifecycle.js";
import { waitForReplyOperationOwnerSettlement } from "../../sessions/session-controller.settlement.js";
import { waitForChatAbortControllerRemoval } from "../chat-abort-lifecycle-internal.js";
import { createChatAbortOps } from "../chat-abort-ops.js";
import type { AgentTerminalSessionDrain } from "../terminal/session-manager.types.js";
import { hasGatewaySessionAbortOwner } from "./chat-abort-authorization.js";
import { abortChatRunsForSessionKeyWithPartials } from "./chat-abort-runtime.js";
import type { ChatAbortSessionSnapshot } from "./chat-aborted-partial.js";
import type { GatewayRequestContext } from "./types.js";

type SessionLifecycleParams = {
  action: "archive" | "delete";
  authorize?: () => void;
  beforeCancel?: () => void | Promise<void>;
  onPrepared?: () => void;
  context: GatewayRequestContext;
  storePath: string;
  sessionKeys: string[];
  sessionId?: string;
  session?: ChatAbortSessionSnapshot;
  agentId: string;
  sessionKey: string;
  defaultAgentId?: string;
  lifecycleIdentities: string[];
};

export type SessionLifecycleDrain = {
  handoffToMutation(): void;
  release(): void;
  hasAuthoritativeWork(): boolean;
};

export class SessionLifecycleWorkspaceRecoveryError extends Error {
  constructor(readonly error: ErrorShape) {
    super(error.message);
  }
}

function hasAuthoritativeSessionWork(
  params: SessionLifecycleParams,
  terminalDrains: readonly AgentTerminalSessionDrain[],
): boolean {
  return (
    isCompetingSessionControllerWorkActive(
      params.storePath,
      params.lifecycleIdentities,
      params.agentId,
    ) ||
    hasSessionControllerQueuedWork(params.storePath, params.lifecycleIdentities, params.agentId) ||
    hasGatewaySessionAbortOwner(params) ||
    terminalDrains.some((drain) => drain.hasWork())
  );
}

/** Drain outside mutation locks; retain the closure until the final mutation owns ingress. */
export async function prepareSessionLifecycleDrain(
  params: SessionLifecycleParams,
): Promise<SessionLifecycleDrain> {
  const timeoutMs = SESSION_CONTROLLER_DRAIN_TIMEOUT_MS;
  const target = captureSessionTarget({
    storeScope: params.storePath,
    sessionKey: params.sessionKey,
    aliases: params.lifecycleIdentities,
    agentId: params.agentId,
    incarnation: params.sessionId,
  });
  const terminalDrains: AgentTerminalSessionDrain[] = [];
  let admittedWork: Promise<void> | undefined;
  let releaseAdmissions = () => {};
  let released = false;
  const release = () => {
    if (released) {
      return;
    }
    released = true;
    try {
      for (const drain of terminalDrains) {
        drain.release();
      }
    } finally {
      releaseAdmissions();
    }
  };
  try {
    let preparedDrain:
      | {
          cancellation: ReturnType<typeof abortChatRunsForSessionKeyWithPartials>;
          controllerDrain: () => Promise<boolean>;
        }
      | undefined;
    const prepared = await runSessionMutation({
      diagnosticLabel: "drain",
      target,
      kind: "delete",
      policy: "allow-live",
      assertCurrent: params.authorize,
      prepare: async ({ operations }) => {
        // Settle preceding mutations before selecting owners, but never await their
        // cancellation completion here: it may need placement and lifecycle recovery.
        params.authorize?.();
        if (params.beforeCancel) {
          await params.beforeCancel();
          params.authorize?.();
        }
        params.onPrepared?.();
        releaseAdmissions = closeSessionControllerAdmission({
          target,
          reason: createAgentRunDirectAbortError(),
          assertCurrent: params.authorize,
        });
        params.authorize?.();
        if (params.sessionId) {
          if (params.context.terminalSessions) {
            for (const sessionKey of new Set([params.sessionKey, ...params.sessionKeys])) {
              const drain = params.context.terminalSessions.beginAgentSessionDrain(
                {
                  kind: "agent",
                  agentSessionKey: sessionKey,
                  agentSessionId: params.sessionId,
                  agentId: params.agentId,
                },
                params.authorize,
              );
              terminalDrains.push(drain);
              void drain.drained.catch(() => {});
            }
          }
        }

        let controllerTargets: Parameters<typeof waitForChatAbortControllerRemoval>[0]["targets"] =
          [];
        const cancellation = abortChatRunsForSessionKeyWithPartials({
          context: params.context,
          ops: createChatAbortOps(params.context),
          sessionKey: params.sessionKey,
          sessionKeyAliases: params.sessionKeys.filter((key) => key !== params.sessionKey),
          sessionId: params.sessionId,
          session: params.session,
          controllerTargets: [target],
          agentId: params.agentId,
          defaultAgentId: params.defaultAgentId,
          stopReason: params.action,
          stopSource: "mutation",
          requester: { isAdmin: true },
          cascadeDescendants: true,
          includeProtectedRuns: true,
          assertCurrent: params.authorize,
          onControllerTargets: (targets) => {
            controllerTargets = targets;
          },
        });
        // Observe failures immediately while the short mutation releases its queues.
        void cancellation.catch(() => {});
        preparedDrain = {
          cancellation,
          controllerDrain: () =>
            Promise.all([
              waitForChatAbortControllerRemoval({ targets: controllerTargets, timeoutMs }),
              ...operations.map((operation) =>
                waitForReplyOperationOwnerSettlement(operation, timeoutMs),
              ),
            ]).then((results) => results.every(Boolean)),
        };
      },
      run: async () => {
        if (!preparedDrain) {
          throw new Error("Session lifecycle drain was not prepared");
        }
        return preparedDrain;
      },
    });
    const abortResult = await prepared.cancellation;
    if (abortResult.unauthorized) {
      throw new Error("Session cancellation lost ownership");
    }
    if (abortResult.error) {
      throw new Error(abortResult.error.message);
    }
    // Start the captured producers' drain deadline before later placement reads.
    const controllerDrain = prepared.controllerDrain();
    void controllerDrain.catch(() => {});

    params.authorize?.();
    admittedWork = startSessionControllerInterruption({
      target,
      admissionsOnly: true,
      assertCurrent: params.authorize,
    }).released;
    void admittedWork.catch(() => {});
    const waitForDrain = (work: Promise<void> | undefined, label: string) =>
      work ? withTimeout(work, timeoutMs, label).then(() => true) : Promise.resolve(true);
    const terminalWork = Promise.all(
      terminalDrains.map((drain) => waitForDrain(drain.drained, "agent terminal lifecycle drain")),
    ).then((results) => results.every(Boolean));
    const drains = await Promise.all([controllerDrain, terminalWork]);
    if (!drains.every(Boolean)) {
      throw new Error(
        `Session work is still active after the lifecycle drain for ${params.sessionKey}. Wait for active work to end, then retry; session storage has been preserved.`,
      );
    }
    // Generic preparation effects have no turn for Stop to cancel; join their controller custody.
    await waitForDrain(admittedWork, "session effect lifecycle drain");
    return {
      // Only the caller's active mutation may replace this mutex-free ingress lease.
      handoffToMutation: () => releaseAdmissions(),
      release,
      hasAuthoritativeWork: () => hasAuthoritativeSessionWork(params, terminalDrains),
    };
  } catch (error) {
    const failures = new Set<unknown>([error]);
    try {
      release();
    } catch (releaseError) {
      failures.add(releaseError);
    }
    if (failures.size > 1) {
      throw new AggregateError([...failures], "Session lifecycle and settlement failed", {
        cause: error,
      });
    }
    throw error;
  }
}
