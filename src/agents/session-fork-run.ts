import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { isTranscriptArtifactProvider } from "../../packages/agent-core/src/harness/session/transcript-model.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import type { TranscriptEntryAnchor } from "../config/sessions/transcript-entry-anchor.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { RuntimePluginToolGrant } from "../plugins/runtime/tool-grant.js";
import { isExpectedRunCancellation } from "../process/expected-run-cancellation.js";
import {
  getGatewayRestartDrainSignal,
  runWithGatewayDetachedWorkAdmission,
} from "../process/gateway-work-admission.js";
import { deliveryContextFromSession } from "../utils/delivery-context.read.js";
import { createCliOnlyRuntimeError } from "./cli-only-runtime.js";
import type { EmbeddedAgentRunResult } from "./run-shared/types.js";
import {
  readSessionForkRequesterFromTurn,
  type SessionForkRequester,
} from "./session-fork-requester.js";
import { assertSessionForkRunSucceeded } from "./session-fork-result.js";
import { resolveSessionModelRef } from "./session-model-ref.js";
import { SessionManager } from "./sessions/session-manager.js";

/**
 * A background agent run on a copy of one session's conversation, through one completed
 * transcript entry. The fork sends the session's own request (system prompt, tool definitions,
 * prompt-cache key and history) and appends its prompt, so the provider serves the session's
 * cached prefix. Every session tool stays listed; only the listed `tools` may execute. It never
 * writes the source transcript, and stops when the source session is reset, replaced or
 * rewritten. Tools see the source through `inputProvenance` (`sourceTool: "session_fork"`).
 */
type SessionForkRunParams = {
  config: OpenClawConfig;
  /** The completed transcript entry the fork reads through. */
  source: TranscriptEntryAnchor;
  prompt: string;
  /** Tools the fork may execute, as admitted by `prepareSessionFork`; empty for a tool-free fork. */
  tools: readonly string[];
  /** Caller-chosen id, so the caller can find what the fork's tools recorded even when it fails. */
  runId: string;
  /** Owner label for admission, lane and diagnostics, such as `core:skill-workshop`. */
  owner: string;
  model: { provider: string; model: string; authProfileId?: string };
  /** The session's durable workspace, never a throwaway worktree. */
  workspaceDir: string;
  /** The finished turn's requester; its current policy is checked again for the run. */
  requester?: SessionForkRequester;
  /** Plugin-owned tools added for this run; the source session's deny policy still applies. */
  runtimePluginToolGrant?: RuntimePluginToolGrant;
  timeoutMs: number;
  /** Output token limit; the session's own when omitted. */
  maxTokens?: number;
  /**
   * Send one read-only prewarm of the session's cached prefix (`StreamOptions.cachePrewarm`):
   * no output, no tools, the session's own tool choice, never a CLI turn. Refused without the
   * session's pinned prompt, since a rebuilt prompt would write a new prefix instead.
   */
  cachePrewarm?: true;
  abortSignal?: AbortSignal;
  /** The caller's own liveness, rechecked with the source fences (for example, a feature switch). */
  assertCallerCurrent?: () => void;
  /** The exact source generation the fork read, reported before the model runs. */
  onSourceAdmitted?: (entry: { sessionId: string; lifecycleRevision?: string | null }) => void;
};

// Retain initiating input across long tool loops without hydrating every result body.
const FORK_TURN_SEARCH_LIMITS = {
  maxBytes: 8_388_608,
  maxEvents: 20_000,
  toolResultOverflow: "omit",
} as const;

type SessionForkTurn = {
  /** Undefined for a turn stored before requester recording; callers use session facts. */
  requester?: SessionForkRequester;
  model?: { provider: string; model: string };
};

/**
 * Facts of the turn a fork reads through: the requester its initiating user message recorded and
 * the model its last provider response ran on. The search stops at that turn's initiating input,
 * within a bounded window. Returns undefined when that window no longer holds the input
 * (too large or compacted mid-turn), so callers refuse instead of guessing the requester.
 */
export async function readSessionForkTurn(
  source: TranscriptEntryAnchor,
  signal?: AbortSignal,
): Promise<SessionForkTurn | undefined> {
  let model: SessionForkTurn["model"];
  const sessionManager = await SessionManager.openModelContextAsync(source, {
    through: source,
    limits: FORK_TURN_SEARCH_LIMITS,
    ...(signal ? { signal } : {}),
  });
  for (const entry of sessionManager.getBranch().toReversed()) {
    if (entry.type !== "message") {
      continue;
    }
    const message: { role?: unknown; provider?: unknown; model?: unknown } = entry.message;
    // Delivery mirrors and other OpenClaw-authored rows are assistant messages no provider
    // answered; taking their marker as the model sends the fork to a model that does not exist.
    if (
      !model &&
      message.role === "assistant" &&
      typeof message.provider === "string" &&
      typeof message.model === "string" &&
      message.provider &&
      message.model &&
      !isTranscriptArtifactProvider(message.provider)
    ) {
      model = { provider: message.provider, model: message.model };
    }
    if (message.role !== "user") {
      continue;
    }
    const meta = asOptionalRecord(Reflect.get(message, "__openclaw"));
    // Steering joins a running turn; the turn's requester is its initiating input.
    if (typeof meta?.steerTargetRunId === "string") {
      continue;
    }
    const requester = readSessionForkRequesterFromTurn(meta);
    return { ...(requester ? { requester } : {}), ...(model ? { model } : {}) };
  }
  return undefined;
}

/**
 * The model a fork runs on: the anchored turn's (else the session's), on the credential the
 * session's own turns use when the provider matches (a user pin or an automatic rotation). The
 * fork's internal session has no stored selection, so without this it could bill another
 * profile and miss the turn's cache.
 */
export function resolveSessionForkModel(params: {
  cfg: OpenClawConfig;
  agentId: string;
  entry: SessionEntry;
  turnModel?: { provider: string; model: string };
}) {
  const sessionModel = resolveSessionModelRef(params.cfg, params.entry, params.agentId);
  const turnModel = params.turnModel ?? sessionModel;
  const sessionProfile =
    turnModel && sessionModel && turnModel.provider === sessionModel.provider
      ? params.entry.authProfileOverride?.trim()
      : undefined;
  return {
    sessionModel,
    turnModel,
    model: turnModel && {
      ...turnModel,
      ...(sessionProfile ? { authProfileId: sessionProfile } : {}),
    },
  };
}

/**
 * Admits a fork before any model call: every fork tool must pass the source session's policy.
 * Returns the session's durable workspace (never a throwaway worktree), or undefined to refuse.
 */
export async function prepareSessionFork(params: {
  config: OpenClawConfig;
  source: Pick<TranscriptEntryAnchor, "agentId" | "sessionKey" | "storePath">;
  tools: readonly string[];
  model: { provider: string; model: string };
  workspaceDir: string;
  requester?: SessionForkRequester;
  /** The authenticated person who asked for the fork through the session, when known. */
  caller?: string;
  runtimePluginToolGrant?: RuntimePluginToolGrant;
}): Promise<{ workspaceDir: string } | undefined> {
  // exec is not on the owner-only list: a fork runs it only on the owner's own turn and, when an
  // authenticated person asked through the session, only when that person sent the turn.
  if (
    params.tools.includes("exec") &&
    (params.requester?.senderIsOwner !== true ||
      (params.caller !== undefined && params.requester.senderId !== params.caller))
  ) {
    return undefined;
  }
  const { prepareConversationCapabilityProfile } =
    await import("./conversation-capability-profile.js");
  const { isToolAllowedByPolicies } = await import("./tool-policy-match.js");
  const { mergeAlsoAllowPolicy } = await import("./tool-policy.js");
  const entry = await readSessionEntryReadOnlyInWorker({
    agentId: params.source.agentId,
    sessionKey: params.source.sessionKey,
    storePath: params.source.storePath,
    projection: "list",
  });
  // A managed-worktree session records its durable workspace for every turn entry point.
  const workspaceDir = entry?.worktree?.canonicalWorkspaceDir ?? params.workspaceDir;
  const { policy } = await prepareConversationCapabilityProfile({
    config: params.config,
    sessionKey: params.source.sessionKey,
    sandboxSessionKey: params.source.sessionKey,
    agentId: params.source.agentId,
    ...sessionConversationFacts(entry),
    ...params.requester,
    runtimePluginToolGrant: params.runtimePluginToolGrant,
    modelProvider: params.model.provider,
    modelId: params.model.model,
    workspaceDir,
  });
  const policies = [
    mergeAlsoAllowPolicy(policy.profilePolicy, policy.profileAlsoAllow),
    mergeAlsoAllowPolicy(policy.providerProfilePolicy, policy.providerProfileAlsoAllow),
    policy.globalPolicy,
    policy.globalProviderPolicy,
    policy.agentPolicy,
    policy.agentProviderPolicy,
    policy.groupPolicy,
    policy.senderPolicy,
    policy.subagentPolicy,
    policy.inheritedToolPolicy,
  ];
  return params.tools.every((tool) => isToolAllowedByPolicies(tool, policies))
    ? { workspaceDir }
    : undefined;
}

/** The delivery channel a session records; a carried requester takes precedence. */
function sessionConversationFacts(entry: SessionEntry | undefined) {
  const delivery = deliveryContextFromSession(entry);
  return {
    ...(delivery?.channel
      ? { messageChannel: delivery.channel, messageProvider: delivery.channel }
      : {}),
    ...(delivery?.accountId ? { agentAccountId: delivery.accountId } : {}),
  };
}
/**
 * `cancelled` marks an expected stop: the caller's signal, a Gateway restart drain, or the
 * source session changing under the fork. Anything else is a failure.
 */
type SessionForkOutcome =
  | { ok: true; result: EmbeddedAgentRunResult }
  | { ok: false; error: unknown; cancelled: boolean };

/**
 * Runs the fork, then the caller's settlement (for example, announcing what the fork's tools
 * committed) inside the same detached admission, so a graceful restart waits for both.
 */
export async function runSessionFork<T>(
  params: SessionForkRunParams,
  settle: (outcome: SessionForkOutcome) => Promise<T>,
): Promise<T> {
  const abortSignal = params.abortSignal
    ? AbortSignal.any([getGatewayRestartDrainSignal(), params.abortSignal])
    : getGatewayRestartDrainSignal();
  // The foreground root has closed by the time a background owner forks. Admit this detached
  // run independently; a real Gateway drain still refuses it.
  return await runWithGatewayDetachedWorkAdmission(
    async () => {
      let outcome: SessionForkOutcome;
      try {
        const result = await runSessionForkInner(params, abortSignal);
        assertSessionForkRunSucceeded(result);
        outcome = { ok: true, result };
      } catch (error) {
        outcome = {
          ok: false,
          error,
          cancelled:
            abortSignal.aborted ||
            isExpectedRunCancellation(error) ||
            (error instanceof Error && error.name === "AbortError"),
        };
      }
      return await settle(outcome);
    },
    `${params.owner}:session-fork`,
    abortSignal,
  );
}

async function runSessionForkInner(
  _params: SessionForkRunParams,
  _abortSignal: AbortSignal,
): Promise<EmbeddedAgentRunResult> {
  // Session forks replay a built-in runtime transcript; this build runs only claude-cli turns.
  throw createCliOnlyRuntimeError();
}
