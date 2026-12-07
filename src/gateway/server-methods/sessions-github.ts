import {
  ErrorCodes,
  type GatewayCoreRequestParams,
  errorShape,
  validateSessionGitHubPublishParams,
  validateSessionGitHubActionParams,
  validateSessionGitHubReadinessParams,
  validateSessionGitHubOptionsParams,
  validateSessionGitHubStatusParams,
  validateSessionGitHubConfirmParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { raceWithTimeout } from "../../../packages/retry/src/index.js";
import { canRefreshGitHubPublicationBase } from "../../agents/sandbox/github-publication.js";
import { getGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { OpenClawStateLeaseAcquisitionError } from "../../state/openclaw-state-lease-error.js";
import { performSessionGitHubPreparation } from "../github-pr-workspace-preparation.js";
import { performSessionGitHubAction } from "../github-publication-actions.js";
import {
  prepareCurrentGitHubPublicationIdentity,
  matchesCurrentGitHubPublicationIdentity,
  prepareGitHubPublicationSession,
} from "../github-publication-availability.js";
import { refreshManagedWorkspaceBase } from "../github-publication-base-refresh.js";
import { GitHubPublicationKnownFailure } from "../github-publication-failure.js";
import { performSessionGitHubInspection } from "../github-publication-inspect.js";
import { createSessionGitHubIssue } from "../github-publication-issue.js";
import { readGitHubPublicationReadiness } from "../github-publication-readiness.js";
import { prepareGitHubPublicationRequesterV2 } from "../github-publication-requester.js";
import { resolveRequestedSessionAgentId } from "../session-request-agent.js";
import { SessionMutationAuthorizationChangedError } from "../session-sharing.js";
import { resolveLocalWorkspaceOwner } from "../workspace/local-workspace-projection.js";
import { prepareGitHubPublicationOptionsRead } from "./github-personal-authorization.js";
import { respondError } from "./response.js";
import type { GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayMethod } from "./validation.js";

type SessionGitHubMethod = Extract<keyof GatewayCoreRequestParams, `sessions.github.${string}`>;
const GITHUB_OPTIONS_TIMEOUT_MS = 5_000;
class GitHubOptionsTimeoutError extends Error {
  constructor() {
    super("GitHub publication options timed out after 5 seconds; retry the request.");
  }
}
const sessionGitHubFailureMessages = {
  "sessions.github.publish": "GitHub publication request failed",
  "sessions.github.action":
    "GitHub pull request action failed; inspect its current state before retrying.",
  "sessions.github.options": "GitHub publication options are unavailable.",
  "sessions.github.readiness": "GitHub publication readiness is unavailable.",
  "sessions.github.status": "GitHub publication status is unavailable.",
  "sessions.github.confirm": "GitHub publication confirmation failed.",
};

function publicationStateUnavailableError() {
  return errorShape(
    ErrorCodes.UNAVAILABLE,
    "GitHub publication state is unavailable; retry after Gateway startup.",
  );
}

function defineSessionGitHubMethod<Method extends SessionGitHubMethod>(
  ...[method, validate, handler]: Parameters<typeof defineValidatedGatewayMethod<Method>>
) {
  return defineValidatedGatewayMethod(method, validate, async (options) => {
    const { agentId, sessionKey } = options.params;
    const key = sessionKey ?? getGatewayToolCallerIdentity()?.sessionKey;
    // Explicit public owners follow request admission, not private deleted-session remapping.
    if (agentId !== undefined && key) {
      const owner = resolveRequestedSessionAgentId(
        options.context.getRuntimeConfig(),
        key,
        agentId,
      );
      if (!owner.ok) {
        options.respond(false, undefined, owner.error);
        return;
      }
    }
    try {
      return await handler(options);
    } catch (error) {
      const publishing = method === "sessions.github.publish";
      if (publishing && error instanceof SessionMutationAuthorizationChangedError) {
        throw error;
      }
      const acquisition =
        error instanceof OpenClawStateLeaseAcquisitionError ? error.outcome : undefined;
      const timedOut = error instanceof GitHubOptionsTimeoutError;
      const forbidden = acquisition
        ? acquisition.kind === "held"
        : !publishing && method !== "sessions.github.action" && !timedOut;
      options.respond(
        false,
        undefined,
        errorShape(
          forbidden ? ErrorCodes.FORBIDDEN : ErrorCodes.UNAVAILABLE,
          error instanceof Error ? error.message : sessionGitHubFailureMessages[method],
          acquisition
            ? {
                retryable: acquisition.kind === "store-unavailable",
                details: { leaseAcquisition: acquisition },
              }
            : timedOut
              ? { retryable: true }
              : publishing &&
                  error instanceof GitHubPublicationKnownFailure &&
                  "idempotencyKey" in options.params &&
                  error.rejection?.idempotencyKey === options.params.idempotencyKey
                ? { details: error.rejection }
                : undefined,
        ),
      );
    }
  });
}

export const sessionsGitHubHandlers: GatewayRequestHandlers = {
  "sessions.github.action": defineSessionGitHubMethod(
    "sessions.github.action",
    validateSessionGitHubActionParams,
    async (options) => {
      if (options.params.action === "create_issue") {
        options.respond(
          true,
          await createSessionGitHubIssue({ ...options, params: options.params }),
        );
        return;
      }
      if (options.params.action === "prepare_pr") {
        await performSessionGitHubPreparation({ ...options, params: options.params });
        return;
      }
      if (options.params.action === "inspect_pr") {
        await performSessionGitHubInspection({ ...options, params: options.params });
        return;
      }
      if (options.params.action !== "refresh_base") {
        await performSessionGitHubAction({ ...options, params: options.params });
        return;
      }
      const caller = getGatewayToolCallerIdentity();
      const { params } = options;
      const sandbox = caller?.workspaceBaseRefreshSandbox;
      if (!canRefreshGitHubPublicationBase(sandbox)) {
        throw new Error(
          "refresh_base needs this session's writable managed sandbox workspace. Sessions that run directly on the host merge the base with git in their workspace, then publish.",
        );
      }
      if (
        caller &&
        (params.sessionKey !== caller.sessionKey ||
          (params.agentId && normalizeAgentId(params.agentId) !== normalizeAgentId(caller.agentId)))
      ) {
        throw new Error("Base refresh must use the current conversation's workspace.");
      }
      using selected = await prepareGitHubPublicationSession(params.sessionKey, {
        agentId: caller?.agentId ?? params.agentId,
        assertCurrent: () => options.sessionMutationAuthorization?.assertCurrent(),
      });
      const loaded = selected.readCurrent();
      if (!loaded.entry?.sessionId) {
        throw new Error("The base refresh session is unavailable.");
      }
      if (loaded.entry.worktree?.githubPullRequest) {
        await performSessionGitHubPreparation({ ...options, params });
        return;
      }
      const session = { agentId: loaded.agentId, sessionKey: loaded.canonicalKey };
      const admitted = await prepareGitHubPublicationRequesterV2(options, session);
      using _ = { [Symbol.dispose]: admitted.release };
      const identity = await prepareCurrentGitHubPublicationIdentity(session.agentId);
      const assertCurrent = () => {
        selected.readCurrent();
        admitted.requester.assertCurrent();
        if (!matchesCurrentGitHubPublicationIdentity({ agentId: session.agentId, identity })) {
          throw new Error("The GitHub identity changed; retry refresh_base.");
        }
      };
      assertCurrent();
      using owner = await resolveLocalWorkspaceOwner({
        ...session,
        cfg: options.context.getRuntimeConfig(),
        assertCurrent,
      });
      if (!owner) {
        throw new Error("Base refresh requires this session's existing local managed workspace.");
      }
      const result = await refreshManagedWorkspaceBase({
        owner,
        identity,
        sandbox,
        signal: options.signal,
        assertCurrent,
        conflictsResolved: params.conflictsResolved,
        baseCommit: params.baseCommit,
      });
      assertCurrent();
      options.respond(true, result);
    },
  ),
  "sessions.github.publish": defineSessionGitHubMethod(
    "sessions.github.publish",
    validateSessionGitHubPublishParams,
    async (options) => {
      respondError(
        options.respond,
        ErrorCodes.UNAVAILABLE,
        "GitHub publication is unavailable on this Gateway",
      );
    },
  ),
  "sessions.github.readiness": defineSessionGitHubMethod(
    "sessions.github.readiness",
    validateSessionGitHubReadinessParams,
    async (options) => {
      const deadline = new AbortController();
      const result = await raceWithTimeout(
        () => readGitHubPublicationReadiness(options, options.params, deadline.signal),
        GITHUB_OPTIONS_TIMEOUT_MS,
        () => {
          const error = new GitHubOptionsTimeoutError();
          deadline.abort(error);
          throw error;
        },
        { ref: false },
      );
      options.respond(true, result);
    },
  ),
  "sessions.github.options": defineSessionGitHubMethod(
    "sessions.github.options",
    validateSessionGitHubOptionsParams,
    async (options) => {
      const deadline = new AbortController();
      await raceWithTimeout(
        async () => {
          using _read = await prepareGitHubPublicationOptionsRead(
            options,
            options.params,
            deadline.signal,
          );
          options.respond(false, undefined, publicationStateUnavailableError());
        },
        GITHUB_OPTIONS_TIMEOUT_MS,
        () => {
          const error = new GitHubOptionsTimeoutError();
          // Revoke this read only; OAuth owns and settles any token rotation already started.
          deadline.abort(error);
          throw error;
        },
        { ref: false },
      );
    },
  ),
  "sessions.github.status": defineSessionGitHubMethod(
    "sessions.github.status",
    validateSessionGitHubStatusParams,
    async (options) => {
      using _read = await prepareGitHubPublicationOptionsRead(options, options.params);
      options.respond(false, undefined, publicationStateUnavailableError());
    },
  ),
  "sessions.github.confirm": defineSessionGitHubMethod(
    "sessions.github.confirm",
    validateSessionGitHubConfirmParams,
    async () => {
      throw new Error("GitHub publication is unavailable.");
    },
  ),
};
