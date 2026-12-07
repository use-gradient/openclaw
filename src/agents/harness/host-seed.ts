import { floorPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { IMAGE_BLOCK_TOKENS } from "../../../packages/agent-core/src/harness/compaction/compaction-cut-point.js";
import { estimateTokens } from "../../../packages/agent-core/src/harness/compaction/compaction.js";
import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import type { SessionTranscriptContextSnapshot } from "../../config/sessions/session-history-read.types.js";
import { boundContextEngineAssembly } from "../../context-engine/bounded-context.js";
import {
  BOUNDED_CONTEXT_NOTICE,
  resolveMaxActiveTranscriptBytes,
} from "../../context-engine/transcript-byte-limit.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { DEFAULT_CONTEXT_TOKENS } from "../defaults.js";
import { log } from "../run-shared/logger.js";
import type { EmbeddedRunAttemptInternalParams } from "../run-shared/run/internal-params.js";
import { readSessionManagerContextAsync } from "../sessions/session-manager-incognito.js";
import type {
  AgentHarnessHostCapabilities,
  AgentHarnessContextMedia,
  AgentHarnessContextMediaRequest,
} from "./host-capability-types.js";

type SeedSourceScope = <T>(run: () => Promise<T>, signal?: AbortSignal) => Promise<T>;

function combineSignals(first?: AbortSignal, second?: AbortSignal) {
  return first && second ? AbortSignal.any([first, second]) : (first ?? second);
}

/** The admitted host owns summary persistence; native threads only consume the bounded view. */
export function bindBoundedSeed(
  input: Partial<EmbeddedRunAttemptInternalParams>,
  assertActive: () => void,
  withSource: SeedSourceScope,
  hostSignal?: AbortSignal,
  media?: { capabilities: Pick<AgentHarnessHostCapabilities, "prepareContextMedia"> },
): Pick<AgentHarnessHostCapabilities, "prepareBoundedSeed" | "prepareContextMedia"> | undefined {
  const { config, workspaceDir, contextEngine } = input;
  const target = input.preparedSessionTarget?.target ?? input.sessionTarget;
  const { agentId, sessionId, sessionKey, storePath } = target ?? {};
  const maxBytes = resolveMaxActiveTranscriptBytes(config);
  if (
    !target ||
    !agentId ||
    !sessionId ||
    !sessionKey ||
    !storePath ||
    !workspaceDir ||
    maxBytes === undefined ||
    (contextEngine && contextEngine.info.id !== "legacy")
  ) {
    return undefined;
  }
  const hostTokenBudget =
    floorPositiveFiniteNumber(input.contextTokenBudget) || DEFAULT_CONTEXT_TOKENS;
  const sessionTarget = { ...target, agentId, sessionId, sessionKey, storePath };
  const attempt = {
    ...input,
    sessionTarget,
    abortSignal: combineSignals(hostSignal, input.abortSignal),
  };
  const prepareMedia = media?.capabilities.prepareContextMedia;
  const preparedMedia = new WeakMap<AgentMessage, AgentHarnessContextMedia>();
  const assertSource = () => {
    assertActive();
    attempt.abortSignal?.throwIfAborted();
    attempt.preparedSessionTarget?.assertCurrent();
  };
  const prepare: NonNullable<AgentHarnessHostCapabilities["prepareBoundedSeed"]> = async ({
    assertCurrent,
    signal: callerSignal,
    tokenBudget: requestedTokenBudget,
  }) => {
    const signal = combineSignals(callerSignal, attempt.abortSignal);
    const assert = () => {
      signal?.throwIfAborted();
      assertSource();
      assertCurrent();
    };
    const emitCompactionProgress = async (data: {
      phase: "start" | "end" | "context_bounded";
      message?: string;
      completed?: boolean;
      qualityDegraded?: true;
      summaryRefused?: true;
    }) => {
      assert();
      // Host-prepared seed notices bypass the native projector that publishes run events.
      if (attempt.runId) {
        emitAgentEvent({ runId: attempt.runId, sessionKey, stream: "compaction", data });
      }
      // The host observer is advisory. Its failure must not abort the turn.
      try {
        await attempt.onAgentEvent?.({ stream: "compaction", data });
      } catch (error) {
        log.warn(`bounded seed observer failed: ${formatErrorMessage(error)}`);
      }
      assert();
    };
    assert();
    const admission = attempt.userTurnTranscriptRecorder?.getAdmissionReceipt();
    const requested = floorPositiveFiniteNumber(requestedTokenBudget);
    const tokenBudget = requested && requested < hostTokenBudget ? requested : hostTokenBudget;
    const maxSeedBytes = Math.min(maxBytes, tokenBudget * 4);
    const admittedKey =
      admission?.idempotencyKey ?? attempt.userTurnTranscriptRecorder?.message?.idempotencyKey;
    const isAdmittedUser = (message: AgentMessage) =>
      message.role === "user" &&
      Boolean(admittedKey) &&
      Reflect.get(message, "idempotencyKey") === admittedKey;
    const refresh = attempt.pluginRuntimeRefreshMessages;
    const handoff =
      refresh || attempt.continuation
        ? [...(refresh ?? []), ...(attempt.continuation?.messages ?? [])]
        : undefined;
    let activeCount = 0;
    let cut = 0;
    const read = async () => {
      const snapshot = await readSessionManagerContextAsync(
        sessionTarget,
        (items, _header, facts) => {
          if (!facts) {
            throw new Error("Native seed read did not return its selection facts");
          }
          return { messages: Array.from(items), facts };
        },
        {
          signal,
          seed: {
            maxBytes: maxSeedBytes,
            tokenBudget,
            admittedKey,
            beforeAdmittedUser: Boolean(handoff),
          },
        },
      );
      assert();
      const { messages: history, facts: seedFacts } = snapshot;
      if (handoff) {
        const active = [
          ...(refresh && seedFacts.admittedUser && !handoff.some(isAdmittedUser)
            ? [seedFacts.admittedUser]
            : []),
          ...handoff,
        ];
        activeCount = active.length;
        return { messages: [...history, ...active], facts: seedFacts };
      }
      return snapshot;
    };
    const select = async (
      messages: AgentMessage[],
      seedFacts: NonNullable<SessionTranscriptContextSnapshot["seed"]>,
    ) => {
      cut = seedFacts.omittedCount;
      const history = activeCount ? messages.slice(0, -activeCount) : messages;
      const active = activeCount ? messages.slice(-activeCount) : [];
      // The snapshot reader already applied the initial byte/token cut before hydration.
      const bounded = { messages: history, estimatedTokens: 0 };
      if (!cut && !prepareMedia && !activeCount) {
        return history;
      }
      const additionalBytes = new Map<AgentMessage, number>();
      if (prepareMedia) {
        for (const message of activeCount ? [...bounded.messages, ...active] : bounded.messages) {
          if (message.role !== "user" && message.role !== "assistant") {
            continue;
          }
          const prepared = await prepareMedia({ message, maxChars: tokenBudget * 4 });
          assert();
          preparedMedia.set(message, prepared);
          additionalBytes.set(
            message,
            Buffer.byteLength(prepared.text ?? "", "utf8") +
              (prepared.text ? 2 : 0) +
              prepared.images.reduce(
                (bytes, image) =>
                  bytes +
                  Math.max(
                    IMAGE_BLOCK_TOKENS * 4,
                    Buffer.byteLength(JSON.stringify(image), "utf8"),
                  ),
                0,
              ),
          );
        }
      }
      // The active exchange is not discardable history, but still consumes delivery capacity.
      const activeTokens = active.reduce(
        (sum, message) =>
          sum + estimateTokens(message) + Math.ceil((additionalBytes.get(message) ?? 0) / 4),
        0,
      );
      if (activeTokens > tokenBudget) {
        throw new Error("Active native continuation exceeds the history delivery allowance");
      }
      let remainingTokens = tokenBudget - activeTokens;
      let bytes = Math.min(maxBytes, remainingTokens * 4);
      const boundHistory = () =>
        boundContextEngineAssembly(bounded, bytes, remainingTokens, additionalBytes).messages;
      let retained = boundHistory();
      cut = seedFacts.omittedCount + history.length - retained.length;
      if (cut) {
        const notice: AgentMessage = {
          role: "user",
          content: BOUNDED_CONTEXT_NOTICE,
          timestamp: 0,
        };
        remainingTokens -= estimateTokens(notice);
        bytes = Math.min(
          maxBytes - Buffer.byteLength(JSON.stringify(notice)) - 1,
          remainingTokens * 4,
        );
        if (bytes < 2) {
          throw new Error("Native history allowance cannot fit its omission notice");
        }
        // A retained oversized turn must not crowd out the summary that covers its older history.
        const summary =
          seedFacts.summary ?? history.findLast((message) => message.role === "compactionSummary");
        const summaryBytes = summary ? Buffer.byteLength(JSON.stringify(summary)) + 1 : 0;
        const summaryTokens = summary ? estimateTokens(summary) : 0;
        const prefix =
          summary && summaryBytes + 2 <= bytes && summaryTokens <= remainingTokens ? [summary] : [];
        bytes -= prefix.length ? summaryBytes : 0;
        remainingTokens -= prefix.length ? summaryTokens : 0;
        if (prefix.length) {
          bounded.messages = bounded.messages.filter((message) => message !== summary);
        }
        retained = boundHistory();
        cut = seedFacts.omittedCount + history.length - retained.length;
        return [notice, ...prefix, ...retained, ...active];
      }
      return activeCount ? [...retained, ...active] : retained;
    };
    // The built-in compactor was removed; oversized history is bounded with a notice instead.
    const snapshot = await read();
    const bounded = await select(snapshot.messages, snapshot.facts);
    assert();
    if (cut) {
      await emitCompactionProgress({ phase: "context_bounded", message: BOUNDED_CONTEXT_NOTICE });
    }
    return bounded;
  };
  return {
    prepareBoundedSeed: (request) => withSource(() => prepare(request), request.signal),
    prepareContextMedia:
      prepareMedia &&
      (async (request: AgentHarnessContextMediaRequest) => {
        assertSource();
        const prepared = preparedMedia.get(request.message) ?? (await prepareMedia(request));
        assertSource();
        return prepared;
      }),
  };
}
