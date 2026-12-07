import type { InternalSessionEntry } from "../../config/sessions.js";
import { isAbortError } from "../../infra/abort-signal.js";
import { formatErrorMessage } from "../../infra/errors.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import { getRemoteSkillEligibility } from "../../skills/runtime/remote.js";
import { resolveReusableWorkspaceSkillSnapshot } from "../../skills/runtime/session-snapshot.js";
import { resolveSkillSnapshotExecutionFileHost } from "../../skills/runtime/skill-snapshot-provenance.js";
import { resolveUserPath } from "../../utils.js";
import { prepareSystemAgentRunAdmission } from "../admitted-run-context.js";
import { normalizeOptionalAgentRuntimeId } from "../agent-runtime-id.js";
import { hasAgentRosterProperty, resolveAgentWorkspaceDir } from "../agent-scope-config.js";
import { resolveAgentDir, resolveSessionAgentIds } from "../agent-scope.js";
import { CLI_AUTH_EPOCH_VERSION, resolveCliAuthEpoch } from "../cli-auth-epoch.js";
import { resolveCliBackendConfig } from "../cli-backends.js";
import {
  CliExecutionAuthProfileError,
  cliBackendAcceptsAuthProfileForwarding,
  resolveCliExecutionAuthProfileId,
} from "../cli-execution-auth.js";
import {
  buildCliSessionForkRunParams,
  persistCliCompactionCheckpoint,
} from "../cli-session-store.js";
import { resolveCliSessionAuthMismatch } from "../cli-session.js";
import { DEFAULT_PROVIDER } from "../defaults.js";
import { buildProviderAuthRecoveryHint } from "../provider-auth-recovery-hint.js";
import { buildCompactionFailureResult } from "./compact-reasons.js";
import type { CompactEmbeddedAgentSessionParams } from "./compact.types.js";
import { resolveCompactionTimeoutMs } from "./compaction-safety-timeout.js";
import type { EmbeddedAgentCompactResult, EmbeddedAgentMeta } from "./types.js";

export type { CompactEmbeddedAgentSessionParams } from "./compact.types.js";

// Persistence intentionally drops runtime catalogs. Restore them before sandbox
// selection and delivery, while already-prepared turns keep their exact snapshot.
export async function hydratePersistedCompactionSkillsSnapshot(
  params: CompactEmbeddedAgentSessionParams,
  sessionAgentId: string,
) {
  const persistedSnapshot = params.skillsSnapshot;
  if (
    !persistedSnapshot ||
    persistedSnapshot.resolvedSkills !== undefined ||
    !(
      persistedSnapshot.prompt.trim() ||
      persistedSnapshot.discoverySkills?.length ||
      persistedSnapshot.librarySelections?.length
    )
  ) {
    return persistedSnapshot;
  }
  const skillRoots = persistedSnapshot.skillRoots;
  const { snapshot } = await resolveReusableWorkspaceSkillSnapshot({
    workspaceDir:
      skillRoots?.agentWorkspaceDir ??
      (params.config && hasAgentRosterProperty(params.config)
        ? resolveAgentWorkspaceDir(params.config, sessionAgentId)
        : (params.bootstrapWorkspaceDir ?? resolveUserPath(params.workspaceDir))),
    executionWorkspaceDir: skillRoots?.executionWorkspaceDir,
    executionWorkspaceFileHost: resolveSkillSnapshotExecutionFileHost(persistedSnapshot),
    config: params.config ?? {},
    agentId: sessionAgentId,
    existingSnapshot: persistedSnapshot,
    skillFilter: persistedSnapshot.skillFilter,
    skillOverrides: persistedSnapshot.skillOverrides,
    resolveEligibility: () => ({
      nodeSkills: persistedSnapshot.nodeSkillsEligibility,
      remote: getRemoteSkillEligibility({
        advertiseExecNode: persistedSnapshot.nodeSkillsEligibility?.canExec === true,
      }),
    }),
    watch: false,
    assertCurrent: () => params.abortSignal?.throwIfAborted(),
  });
  return snapshot;
}

export async function compactNativeCliSession(params: {
  replyOperation?: ReplyOperation;
  runtime: string | undefined;
  compactParams: CompactEmbeddedAgentSessionParams;
  runControlOperation?: (run: (entry?: InternalSessionEntry) => Promise<void>) => Promise<void>;
}): Promise<EmbeddedAgentCompactResult | undefined> {
  const runtime = normalizeOptionalAgentRuntimeId(params.runtime);
  if (!runtime || params.compactParams.trigger !== "manual") {
    return undefined;
  }
  const backend = resolveCliBackendConfig(runtime, params.compactParams.config, {
    agentId: params.compactParams.agentId,
  });
  if (!backend?.ownsNativeCompaction) {
    return undefined;
  }
  const manualCompaction = backend.manualCompaction;
  if (!manualCompaction) {
    return buildCompactionFailureResult(
      `CLI backend "${runtime}" owns compaction but does not support manual compaction.`,
    );
  }
  const cliSessionBinding = params.compactParams.cliSessionBinding;
  const cliSessionId = (cliSessionBinding?.sessionId ?? params.compactParams.cliSessionId)?.trim();
  if (!cliSessionId) {
    return buildCompactionFailureResult(
      `CLI backend "${runtime}" cannot manually compact without a resumable native session.`,
    );
  }
  const { runCliAgent } = await import("../cli-runner.js");
  const runId = `${params.compactParams.runId ?? params.compactParams.sessionId}:native-compact`;
  const sessionAgentId = resolveSessionAgentIds({
    sessionKey: params.compactParams.sessionKey,
    config: params.compactParams.config,
    agentId: params.compactParams.agentId,
  }).sessionAgentId;
  // The session pin names the model provider's credential (for example the auto-selected
  // "anthropic:default" API key). Reply turns convert it for the CLI child; compaction must too,
  // or the native session is compacted on the metered key instead of the backend's own login.
  const config = params.compactParams.config ?? {};
  const agentDir = params.compactParams.agentDir ?? resolveAgentDir(config, sessionAgentId);
  const claudeBinding = backend.id === "claude-cli" ? cliSessionBinding : undefined;
  const explicitClaudePin =
    claudeBinding && params.compactParams.authProfileIdSource !== "auto"
      ? params.compactParams.authProfileId
      : undefined;
  let forwardedAuthProfileId = cliSessionBinding?.authProfileId;
  if ((!forwardedAuthProfileId || explicitClaudePin) && params.compactParams.authProfileId) {
    if (
      cliBackendAcceptsAuthProfileForwarding({
        provider: runtime,
        config,
        agentId: params.compactParams.agentId,
      })
    ) {
      try {
        forwardedAuthProfileId = await resolveCliExecutionAuthProfileId({
          cliExecutionProvider: runtime,
          authProfileProvider: params.compactParams.provider ?? DEFAULT_PROVIDER,
          config,
          agentDir,
          selected: {
            authProfileId: params.compactParams.authProfileId,
            authProfileIdSource: params.compactParams.authProfileIdSource,
          },
          sessionBinding: cliSessionBinding,
        });
      } catch (err) {
        if (err instanceof CliExecutionAuthProfileError) {
          // Never substitute another account; tell the user how to restore or switch it.
          const recovery = buildProviderAuthRecoveryHint({
            provider: params.compactParams.provider ?? DEFAULT_PROVIDER,
            config,
            workspaceDir: params.compactParams.workspaceDir,
          });
          return buildCompactionFailureResult(
            `CLI backend "${runtime}" cannot compact with the selected account: ${err.message} ${recovery} Or select an available account with /model, then run /compact again.`,
          );
        }
        throw err;
      }
    } else {
      forwardedAuthProfileId = params.compactParams.authProfileId;
    }
  }
  // The successor ID can be durable before settlement replaces the parent's account.
  if (claudeBinding && (claudeBinding.forkNextResume || explicitClaudePin)) {
    const authEpoch = await resolveCliAuthEpoch({
      provider: runtime,
      agentDir,
      authProfileId: forwardedAuthProfileId,
    });
    if (
      resolveCliSessionAuthMismatch({
        binding: claudeBinding,
        authProfileId: forwardedAuthProfileId,
        authEpoch,
        authEpochVersion: CLI_AUTH_EPOCH_VERSION,
      })
    ) {
      return buildCompactionFailureResult(
        claudeBinding.forkNextResume
          ? "This fork uses a different Claude account from its parent. Send a message in this fork first, then run /compact again."
          : "This Claude session belongs to a different account. Send a message with the selected account first, then run /compact again.",
      );
    }
  }
  const preparedRunAdmission = prepareSystemAgentRunAdmission(
    params.compactParams.config ?? {},
    runId,
    sessionAgentId,
    "agents.native-compaction",
  );
  let compactedMeta: EmbeddedAgentMeta | undefined;
  try {
    const runControlOperation = async (entry?: InternalSessionEntry) => {
      const target = params.compactParams.sessionTarget;
      const forkOnResume = cliSessionBinding?.forkNextResume === true;
      const skillsSnapshot = await hydratePersistedCompactionSkillsSnapshot(
        params.compactParams,
        sessionAgentId,
      );
      const result = await runCliAgent({
        replyOperation: params.replyOperation,
        preparedRunAdmission,
        sessionId: params.compactParams.sessionId,
        sessionKey: params.compactParams.sessionKey,
        sessionFile: params.compactParams.sessionFile,
        agentId: params.compactParams.agentId,
        workspaceDir: params.compactParams.workspaceDir,
        cwd: params.compactParams.cwd,
        agentDir: params.compactParams.agentDir,
        config: params.compactParams.config,
        prompt: manualCompaction.buildPrompt(params.compactParams.customInstructions),
        provider: runtime,
        modelProvider: params.compactParams.provider,
        model: params.compactParams.model,
        thinkLevel: params.compactParams.thinkLevel,
        timeoutMs: resolveCompactionTimeoutMs(params.compactParams.config),
        runId,
        cliSessionId,
        forkCliSessionOnResume: forkOnResume,
        ...(forkOnResume && target?.storePath && target.sessionKey
          ? buildCliSessionForkRunParams({
              agentId: sessionAgentId,
              provider: runtime,
              sessionKey: target.sessionKey,
              storePath: target.storePath,
              expectedSession: entry,
              expectedCliSessionId: cliSessionId,
              abortSignal: params.compactParams.abortSignal,
            })
          : {}),
        ...(cliSessionBinding ? { cliSessionBinding } : {}),
        ...(forwardedAuthProfileId ? { authProfileId: forwardedAuthProfileId } : {}),
        ...(params.compactParams.sessionEntry
          ? { sessionEntry: params.compactParams.sessionEntry }
          : {}),
        contextWindow: params.compactParams.sessionEntry?.contextWindow,
        // Forward the turn's prompt inputs so the compact control op rebuilds
        // the same request prefix (system prompt, MCP, skills) and the provider
        // cache hits instead of rewriting history at cache-write price.
        chatType: params.compactParams.chatType,
        agentAccountId: params.compactParams.agentAccountId,
        conversationToolPolicy: params.compactParams.conversationToolPolicy,
        messageChannel: params.compactParams.messageChannel,
        messageProvider: params.compactParams.messageProvider,
        skillsSnapshot,
        toolOverrides: params.compactParams.toolOverrides,
        ownerNumbers: params.compactParams.ownerNumbers,
        sourceReplyDeliveryMode: params.compactParams.sourceReplyDeliveryMode,
        extraSystemPrompt: params.compactParams.extraSystemPrompt,
        bootstrapWorkspaceDir: params.compactParams.bootstrapWorkspaceDir,
        trigger: "manual",
        controlOperation: "compact",
        disableCliLiveSession: true,
        // Queued execution retires the warm process before this control turn rewrites history.
        // Also join any resources retained by the control turn before reporting completion.
        cleanupCliLiveSessionOnRunEnd: true,
        allowEmptyAssistantReplyAsSilent: true,
        abortSignal: params.compactParams.abortSignal,
      });
      compactedMeta = result.meta.agentMeta;
      if (compactedMeta?.compactionCount === 0) {
        return; // The transcript was not rewritten; its checkpoint is still current.
      }
      if (entry && target?.storePath && target.sessionKey && compactedMeta?.cliSessionBinding) {
        await persistCliCompactionCheckpoint({
          agentId: sessionAgentId,
          provider: runtime,
          storePath: target.storePath,
          sessionKey: target.sessionKey,
          expectedSession: entry,
          binding: compactedMeta.cliSessionBinding,
          assertCommitAllowed: () => params.compactParams.abortSignal?.throwIfAborted(),
        });
      }
    };
    await (params.runControlOperation
      ? params.runControlOperation(runControlOperation)
      : runControlOperation());
  } catch (err) {
    const signal = params.compactParams.abortSignal;
    if (signal?.aborted && (isAbortError(err) || err === signal.reason)) {
      throw err;
    }
    return buildCompactionFailureResult(
      `CLI backend "${runtime}" failed to compact its native session: ${formatErrorMessage(err)}`,
    );
  } finally {
    preparedRunAdmission.close();
  }
  if (compactedMeta?.compactionCount === 0) {
    return { ok: true, compacted: false, reason: compactedMeta.compactionSkipReason };
  }
  // Sizes come from the backend's own compaction record, when it reports one.
  const tokensBefore = compactedMeta?.compactionTokensBefore;
  return {
    ok: true,
    compacted: true,
    reason: `CLI backend "${runtime}" compacted its native session.`,
    ...(tokensBefore !== undefined
      ? { result: { tokensBefore, tokensAfter: compactedMeta?.compactionTokensAfter } }
      : {}),
  };
}
