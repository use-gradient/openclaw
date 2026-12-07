import { randomUUID } from "node:crypto";
import { SESSION_COMPANION_MAX_MS } from "../../packages/gateway-protocol/src/session-companion-contract.js";
import {
  bindOperatorModelExecution,
  prepareSystemAgentRunAdmission,
  type AdmittedRunOperatorAuthority,
  type PreparedAgentRunAdmission,
} from "../agents/admitted-run-context.js";
import { buildBtwCliPrompt } from "../agents/btw-prompts.js";
import { createCliOnlyRuntimeError } from "../agents/cli-only-runtime.js";
import type { PreparedCliRunContext } from "../agents/cli-runner/types.js";
import type { ModelRef } from "../agents/model-ref-shared.js";
import { makeZeroUsageSnapshot } from "../agents/usage.js";
import { resolveSessionStorePathCore } from "../config/sessions.js";
import type { SessionEntryCreateWithTranscriptOptions } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { Message, ImageContent } from "../llm/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { SessionCompanionAskError } from "./session-companion-errors.js";
import {
  resolveSessionCompanionModel,
  type SessionCompanionRunControls,
  resolveSessionCompanionCliRuntime,
} from "./session-companion-policy.js";
import type { SessionCompanionPromptMessage } from "./session-companion-prompt.js";

const companionLog = createSubsystemLogger("gateway/session-companion");

export type SessionCompanionRunParams = {
  cfg: OpenClawConfig;
  agentId: string;
  modelRef: string;
  cliPrimary?: ModelRef;
  controls?: SessionCompanionRunControls;
  sessionKey: string;
  workspaceDir: string;
  systemPrompt: string;
  messages: SessionCompanionPromptMessage[];
  images?: ImageContent[];
  operatorAuthority?: AdmittedRunOperatorAuthority;
  assertSourceCurrent?: () => void;
  followRegistration?: SessionEntryCreateWithTranscriptOptions["followRegistration"];
  assertInputCurrent?: () => void;
  signal: AbortSignal;
  onExecutionStarted: () => void;
};

const EMPTY_USAGE = makeZeroUsageSnapshot();

function toRunnerHistoryMessage(
  message: SessionCompanionPromptMessage,
  selection: { provider: string; modelId: string },
): Message {
  if (message.role === "user") {
    return { role: "user", content: message.content, timestamp: message.ts };
  }
  return {
    role: "assistant",
    content: [{ type: "text", text: message.content }],
    api: "openai-responses",
    provider: selection.provider,
    model: selection.modelId,
    usage: EMPTY_USAGE,
    stopReason: "stop",
    timestamp: message.ts,
  };
}

export async function runSessionCompanionModel(params: SessionCompanionRunParams): Promise<string> {
  params.assertSourceCurrent?.();
  params.assertInputCurrent?.();
  const selectedModel = resolveSessionCompanionModel(params);
  const current = params.messages.at(-1);
  if (!current || current.role !== "user") {
    throw new Error("Session companion has no current question.");
  }
  const cliRuntime = await resolveSessionCompanionCliRuntime({
    cfg: params.cfg,
    agentId: params.agentId,
    selection: selectedModel,
  });
  if (cliRuntime && params.images?.length) {
    throw new SessionCompanionAskError(
      "image-input-unsupported",
      "Side chat on a CLI runtime cannot read images. Choose an image-capable utility model and retry.",
    );
  }
  const runId = `session-companion-${randomUUID()}`;
  const storePath = resolveSessionStorePathCore(params.cfg.session?.store, {
    agentId: params.agentId,
  });
  const { prepareInternalSessionEffectsSession, removeInternalSessionEffectsSession } =
    await import("../agents/internal-session-effects.js");
  const target = await prepareInternalSessionEffectsSession({
    agentId: params.agentId,
    cwd: params.workspaceDir,
    runId,
    storePath,
    followRegistration: params.followRegistration,
  });
  const expectedSeedOwner = {
    lifecycleRevision: target.sessionEntry.lifecycleRevision,
    activeWriterRunId: target.sessionEntry.activeWriterRunId,
  };
  let executionStarted = false;
  let preparedRunAdmission: PreparedAgentRunAdmission | undefined;
  let modelExecution: ReturnType<typeof bindOperatorModelExecution>;
  try {
    modelExecution = bindOperatorModelExecution(params.operatorAuthority, {
      provider: selectedModel.provider,
      model: selectedModel.modelId,
    });
    const abortSignal = modelExecution
      ? AbortSignal.any([params.signal, modelExecution.signal])
      : params.signal;
    preparedRunAdmission = prepareSystemAgentRunAdmission(
      params.cfg,
      runId,
      params.agentId,
      "session-companion.ask",
      params.assertSourceCurrent,
      params.operatorAuthority,
    );
    if (cliRuntime) {
      executionStarted = true;
      // Subscription-backed CLI runtimes have no direct provider credential. Their
      // tool-free side question uses bounded context because the CLI bridge cannot
      // scope read-only session tools to the observed session.
      const [{ prepareCliRunContext }, { executePreparedCliRun }] = await Promise.all([
        import("../agents/cli-runner/prepare.runtime.js"),
        import("../agents/cli-runner/execute.runtime.js"),
      ]);
      let prepared: PreparedCliRunContext | undefined;
      let answer: string;
      try {
        params.assertSourceCurrent?.();
        prepared = await prepareCliRunContext({
          preparedRunAdmission,
          sessionId: target.sessionId,
          sessionKey: target.sessionKey,
          sessionEntry: target.sessionEntry,
          sessionFile: target.sessionFile,
          agentId: params.agentId,
          trigger: "manual",
          workspaceDir: params.workspaceDir,
          config: params.cfg,
          prompt: buildBtwCliPrompt({
            messages: params.messages.slice(0, -1).map((message) =>
              toRunnerHistoryMessage(message, {
                provider: cliRuntime,
                modelId: selectedModel.modelId,
              }),
            ),
            question: current.content,
            imageCount: 0,
          }),
          extraSystemPrompt: params.systemPrompt,
          executionMode: "side-question",
          provider: cliRuntime,
          model: selectedModel.modelId,
          ...(params.controls?.thinkLevel ? { thinkLevel: params.controls.thinkLevel } : {}),
          requesterModel: { provider: selectedModel.provider, model: selectedModel.modelId },
          disableTools: true,
          timeoutMs: SESSION_COMPANION_MAX_MS,
          runTimeoutOverrideMs: SESSION_COMPANION_MAX_MS,
          runId,
          authProfileId: selectedModel.profileId,
          abortSignal,
        });
        abortSignal.throwIfAborted();
        params.assertSourceCurrent?.();
        params.onExecutionStarted();
        answer = (await executePreparedCliRun(prepared)).text;
      } finally {
        try {
          await prepared?.preparedBackend.cleanup?.();
        } catch (error) {
          companionLog.warn("Side chat backend cleanup failed", { error });
        }
      }
      modelExecution?.assertCurrent();
      return answer;
    }
    throw createCliOnlyRuntimeError();
  } finally {
    try {
      preparedRunAdmission?.close();
      await removeInternalSessionEffectsSession(
        target,
        executionStarted ? undefined : expectedSeedOwner,
      ).catch((error: unknown) => {
        // Cleanup must not replace a completed answer or replay it through fallback.
        companionLog.warn("Side chat internal session cleanup failed", { error });
      });
    } finally {
      modelExecution?.release();
    }
  }
}
