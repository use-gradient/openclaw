// Restart sentinels publish restart outcomes without launching agent work.
import {
  resolveCorrelatedSubagentDelivery,
  settleCorrelatedSubagentDelivery,
} from "../agents/subagents/completion/subagent-completion-delivery.js";
import type { CliDeps } from "../cli/deps.types.js";
import { getRuntimeConfig } from "../config/io.js";
import { resolveSystemMainSessionTarget } from "../config/sessions.js";
import { appendAssistantMessageToSessionTranscript } from "../config/sessions/transcript.js";
import { removeCronRunContinuationSessionIfIdle } from "../cron/run-continuation-cleanup.js";
import {
  captureDeliveryQueueStateContext,
  type DeliveryQueueStateContext,
} from "../infra/delivery-queue-state-context.js";
import { formatErrorMessage } from "../infra/errors.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import {
  clearRestartSentinelIfRevision,
  formatRestartSentinelMessage,
  summarizeRestartSentinel,
} from "../infra/restart-sentinel.js";
import {
  recoverPendingSessionDeliveries,
  type SessionDeliveryRecoveryLogger,
  type SettleSessionDeliveryFn,
} from "../infra/session-delivery-queue-recovery.js";
import type { QueuedSessionDelivery } from "../infra/session-delivery-queue.records.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { OpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.types.js";
import { deliverQueuedGeneratedMediaCompletion } from "./server-restart-sentinel-agent-delivery.js";
import {
  deliverRestartSentinelNotice,
  enqueueRestartSentinelNotice,
} from "./server-restart-sentinel-notice.js";
import { readRestartSentinelStartupSnapshot } from "./server-restart-sentinel-snapshot.js";
import { findCanonicalStoreMatch } from "./session-utils-store-selection.js";
import { resolveGatewaySessionStoreTargetInWorker } from "./session-utils-store-worker.js";
import { runStartupTasks, type StartupTask } from "./startup-tasks.js";
import { resolveUpdateRunNoticeTarget } from "./update-run-notice-target.js";

const log = createSubsystemLogger("gateway/restart-sentinel");

/** Settles every queue entry through its durable producer before cron cleanup. */
export const settleQueuedSessionDelivery: SettleSessionDeliveryFn = async (
  entry,
  outcome,
  queueContext,
) => {
  await settleCorrelatedSubagentDelivery(entry, outcome, queueContext);
  await removeCronRunContinuationSessionIfIdle(entry.sessionKey, entry.id, queueContext);
};

export async function deliverQueuedSessionDelivery(params: {
  deps: CliDeps;
  entry: QueuedSessionDelivery;
  queueContext: OpenClawStateWorkerContext;
  resolveGatewayContext?: import("./server-methods/types.js").GatewayContextResolver;
}) {
  params.queueContext.admission.assertCurrent();
  // Legacy inference rows are intentionally inert. Only already-produced media
  // belongs to the delivery queue; graceful restart resumption has one owner.
  if (params.entry.kind !== "agentTurn" || !params.entry.expectedMediaUrls?.length) {
    return;
  }
  const queuedEntry = resolveCorrelatedSubagentDelivery(params.entry);
  if (queuedEntry.kind !== "agentTurn") {
    return;
  }
  if (queuedEntry.requesterBinding) {
    await deliverQueuedGeneratedMediaCompletion({
      ...params,
      ...queuedEntry.requesterBinding,
      entry: queuedEntry,
      canonicalKey: queuedEntry.requesterBinding.sessionKey,
    });
    return;
  }
  const cfg = getRuntimeConfig();
  const { agentId, store, storeKeys, storePath, canonicalKey } =
    await resolveGatewaySessionStoreTargetInWorker({
      cfg,
      key: queuedEntry.sessionKey,
      env: params.queueContext.environment,
      assertActive: () => params.queueContext.admission.assertCurrent(),
    });
  params.queueContext.admission.assertCurrent();
  await deliverQueuedGeneratedMediaCompletion({
    ...params,
    entry: queuedEntry,
    canonicalKey,
    agentId,
    storePath,
    sessionEntry: findCanonicalStoreMatch(store, storeKeys)?.entry,
  });
}

export async function recoverPendingProducedSessionDeliveries(params: {
  deps: CliDeps;
  queueContext: OpenClawStateWorkerContext;
  log?: SessionDeliveryRecoveryLogger;
  maxEnqueuedAt?: number;
  resolveGatewayContext?: import("./server-methods/types.js").GatewayContextResolver;
}) {
  await recoverPendingSessionDeliveries({
    queueContext: params.queueContext,
    deliver: (entry, { queueContext }) =>
      deliverQueuedSessionDelivery({ ...params, entry, queueContext }),
    log: params.log ?? log,
    maxEnqueuedAt: params.maxEnqueuedAt,
    onSettled: settleQueuedSessionDelivery,
  });
}

async function loadRestartSentinelStartupTask(params: {
  scheduler: GatewayScheduler;
  signal: AbortSignal;
  deps: CliDeps;
  context: DeliveryQueueStateContext;
  shouldRun?: () => boolean;
}): Promise<StartupTask | null> {
  const noticeContext = params.context;
  const queueContext = noticeContext.workerContext;
  const env = queueContext.environment;
  const snapshot = await readRestartSentinelStartupSnapshot(params);
  if (!snapshot) {
    return null;
  }
  const { sentinel } = snapshot;
  const payload = sentinel.payload;
  const sentinelRevision = sentinel.revision;
  const sessionKey = payload.sessionKey?.trim();
  const noticeMessage = formatRestartSentinelMessage(payload);
  const summary = summarizeRestartSentinel(payload);

  const run = async () => {
    if (params.signal.aborted || params.shouldRun?.() === false) {
      return { status: "skipped" as const, reason: "gateway-stopped" };
    }
    let routedSessionKey = sessionKey;
    let wakeAgentId: string | undefined;
    if (!routedSessionKey) {
      const controlPlaneOnlyAcknowledgement =
        (payload.kind === "config-patch" || payload.kind === "config-apply") &&
        (typeof payload.message !== "string" || payload.message.trim().length === 0) &&
        !payload.deliveryContext &&
        payload.threadId == null;
      if (controlPlaneOnlyAcknowledgement) {
        // A targetless control-plane acknowledgement has no agent turn to
        // resume. An inferred wake can bootstrap an unrelated workspace on boot.
        const consumed = await clearRestartSentinelIfRevision(sentinelRevision, env);
        if (!consumed) {
          log.info(`${summary}: newer restart sentinel preserved while consuming acknowledgement`);
        }
        return { status: "ran" as const };
      }
      const systemTarget = resolveSystemMainSessionTarget(getRuntimeConfig());
      // Session-less recovery belongs to system work, never another agent's recent conversation.
      routedSessionKey = systemTarget.sessionKey;
      wakeAgentId = systemTarget.agentId;
    }

    const cfg = getRuntimeConfig();
    const sessionTarget = await resolveGatewaySessionStoreTargetInWorker({
      cfg,
      key: routedSessionKey,
      agentId: wakeAgentId,
      env,
      assertActive: () => queueContext.admission.assertCurrent(),
    });
    queueContext.admission.assertCurrent();
    const { canonicalKey } = sessionTarget;
    const match = findCanonicalStoreMatch(sessionTarget.store, sessionTarget.storeKeys);
    const entry = match?.entry;
    const session = {
      cfg,
      ...sessionTarget,
      entry,
      legacyKey: match?.key !== canonicalKey ? match?.key : undefined,
    };
    const target = await resolveUpdateRunNoticeTarget({
      cfg,
      sessionKey,
      session,
      env,
      explicitDeliveryContext: sessionKey ? payload.deliveryContext : undefined,
      threadId: sessionKey ? payload.threadId : undefined,
    });
    queueContext.admission.assertCurrent();
    if (target.kind === "none") {
      // A diagnostic wake would bypass the same owner-only notice decision.
      await clearRestartSentinelIfRevision(sentinelRevision, env);
      return { status: "ran" as const };
    }
    const route = target.kind === "route" ? target.route : undefined;
    let noticeQueueId: string | undefined;
    let noticeQueueCreated = false;

    if (target.kind === "internal") {
      const { agentId, entry: internalEntry, storePath } = target.session;
      const notice = await appendAssistantMessageToSessionTranscript({
        agentId,
        sessionKey: canonicalKey,
        expectedSessionId: internalEntry.sessionId,
        expectedLifecycleRevision: internalEntry.lifecycleRevision ?? null,
        storePath,
        text: noticeMessage,
        idempotencyKey: `restart-sentinel-notice:${canonicalKey}:${sentinelRevision}`,
      }).catch((error: unknown) => ({ ok: false as const, reason: formatErrorMessage(error) }));
      if (!notice.ok) {
        log.warn(`${summary}: internal restart notice append failed: ${notice.reason}`, {
          sessionKey: canonicalKey,
        });
        throw new Error(`Restart notice could not be persisted: ${notice.reason}`);
      }
    }

    if (route) {
      const queuedNotice = await enqueueRestartSentinelNotice(
        {
          cfg,
          ...route,
          message: noticeMessage,
          sessionKey: canonicalKey,
          revision: sentinelRevision,
        },
        noticeContext,
      );
      noticeQueueId = queuedNotice.id;
      noticeQueueCreated = queuedNotice.created;
    }

    // Every downstream intent is durable before consuming the singleton. A
    // failed or stale compare-delete cannot lose work or remove a newer row.
    const consumed = await clearRestartSentinelIfRevision(sentinelRevision, env);
    if (params.signal.aborted || params.shouldRun?.() === false) {
      return { status: "skipped" as const, reason: "gateway-stopped" };
    }
    if (!consumed) {
      log.info(`${summary}: newer restart sentinel preserved while draining durable work`, {
        sessionKey: canonicalKey,
      });
    }

    if (route && noticeQueueId && noticeQueueCreated) {
      await deliverRestartSentinelNotice(
        {
          deps: params.deps,
          cfg,
          sessionKey: canonicalKey,
          summary,
          message: noticeMessage,
          ...route,
          queueId: noticeQueueId,
        },
        noticeContext,
      );
    } else if (noticeQueueId && !noticeQueueCreated) {
      log.info(`${summary}: durable restart notice already owned`, { sessionKey: canonicalKey });
    }

    return { status: "ran" as const };
  };

  return {
    source: "restart-sentinel",
    ...(sessionKey ? { sessionKey } : {}),
    run,
  };
}

export async function scheduleRestartSentinelWake(params: {
  scheduler: GatewayScheduler;
  signal: AbortSignal;
  deps: CliDeps;
  context?: DeliveryQueueStateContext;
  shouldRun?: () => boolean;
}) {
  if (params.signal.aborted || params.shouldRun?.() === false) {
    return;
  }
  const task = await loadRestartSentinelStartupTask({
    ...params,
    context: params.context ?? captureDeliveryQueueStateContext(),
  });
  if (!task) {
    return;
  }
  await runStartupTasks({ tasks: [task], log });
}
