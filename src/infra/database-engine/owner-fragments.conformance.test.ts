import path from "node:path";
import { describe, expect, it } from "vitest";
import type {
  AuditEventInput,
  OutboundMessageProgressInput,
} from "../../audit/audit-event-types.js";
import {
  captureExecutionIdentityAdmissionEnvelope,
  executionIdentityFacts,
} from "../../audit/execution-identity.test-support.js";
import { resolveCronJobConfigRevision } from "../../cron/config-revision.js";
import { loadCronJobsStore, saveCronJobsStore } from "../../cron/store.js";
import { makeStore } from "../../cron/store.test-support.js";
import {
  insertOperatorApproval,
  listCronStandingGrants,
  resolveOperatorApproval,
} from "../../gateway/operator-approval-store.js";
import type { NewOperatorApproval } from "../../gateway/operator-approval-store.types.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { executeOpenClawStateWorker } from "../../state/openclaw-state-worker-store.js";
import { withEngineStoreAdmission as admit } from "./admission-scope.js";
import { mixedAgentConnection, useMixedAgentPair } from "./mixed-agent.conformance.test-support.js";

function approval(id: string, now: number): NewOperatorApproval {
  return {
    id,
    kind: "exec",
    presentation: {
      kind: "exec",
      commandText: "echo synthetic",
      allowedDecisions: ["allow-once", "allow-always", "deny"],
    },
    source: { agentId: "main", runId: `run-${id}`, toolName: "exec" },
    runtimeEpoch: "pgfacts-runtime",
    createdAtMs: now,
    expiresAtMs: now + 60_000,
  };
}

function rows(sql: string) {
  return admit(() => openOpenClawStateDatabase().db.prepare(sql).all());
}

function launchClaim(prefix: string) {
  return {
    launchId: `${prefix}-launch`,
    planHash: "a".repeat(64),
    gatewayNamespace: `${prefix}-gateway`,
    environmentId: `${prefix}-environment`,
    sessionId: `${prefix}-session`,
    ownerEpoch: 1,
    placementGeneration: 1,
    runId: `${prefix}-run`,
  };
}

describe.skipIf(!mixedAgentConnection).each(["sqlite", "postgres"] as const)(
  "%s first-use owner schema admission",
  (engine) => {
    const fixture = useMixedAgentPair(engine, engine);

    it("retains the execution identity with a newly inserted approval", async () => {
      const now = Date.now();
      expect(
        await insertOperatorApproval({
          approval: {
            ...approval("pgfacts-bound", now),
            executionIdentityToken: {
              tokenVersion: 1,
              createdAt: now,
              runId: "run-pgfacts-bound",
              contextId: "pgfacts-approval-context",
              executionId: "pgfacts-approval-execution",
            },
          },
        }),
      ).toMatchObject({ outcome: "inserted" });
      expect(rows("SELECT * FROM operator_approval_execution_identities")).toContainEqual({
        approval_id: "pgfacts-bound",
        source_context_id: "pgfacts-approval-context",
        source_execution_id: "pgfacts-approval-execution",
      });
    });

    it("mints a durable standing grant during approval resolution", async () => {
      const storePath = path.join(fixture.root, "cron", "pgfacts-grant.json");
      const job = makeStore("pgfacts-grant-job", false).jobs[0]!;
      await saveCronJobsStore(storePath, { version: 1, jobs: [job] });
      const loaded = (await loadCronJobsStore(storePath)).jobs[0]!;
      const now = Date.now();
      await insertOperatorApproval({ approval: approval("pgfacts-grant", now) });
      expect(
        await resolveOperatorApproval({
          id: "pgfacts-grant",
          decision: "allow-always",
          resolver: { kind: "device", id: "pgfacts-reviewer" },
          nowMs: now + 1,
          standingGrant: {
            kind: "cron",
            agentId: "main",
            cronJobId: loaded.id,
            jobConfigRevision: resolveCronJobConfigRevision(loaded),
            operationBinding: "pgfacts-operation",
            expiresAtMs: null,
          },
        }),
      ).toMatchObject({ outcome: "resolved" });
      expect(await listCronStandingGrants()).toContainEqual(
        expect.objectContaining({
          mintedByApprovalId: "pgfacts-grant",
          cronJobId: loaded.id,
          operationBinding: "pgfacts-operation",
        }),
      );
    });

    it("persists outbound progress and terminal execution bindings through the audit worker", async () => {
      const now = Date.now();
      const context = captureOpenClawStateWorkerContext();
      const envelope = captureExecutionIdentityAdmissionEnvelope(
        executionIdentityFacts("pgfacts-outbound-run"),
        { now, contextId: "pgfacts-context", executionId: "pgfacts-execution" },
      );
      const base = {
        sourceId: "pgfacts-message",
        sourceSequence: 1,
        occurredAt: now,
        kind: "message" as const,
        actorType: "agent" as const,
        actorId: "main",
        agentId: "main",
        runId: envelope.runId,
        direction: "outbound" as const,
        channel: "qa-channel",
        conversationKind: "direct" as const,
        executionIdentityToken: {
          tokenVersion: 1 as const,
          contextId: envelope.contextId,
          executionId: envelope.executionId,
          runId: envelope.runId,
          createdAt: now,
        },
      };
      const progress: OutboundMessageProgressInput = {
        ...base,
        action: "message.outbound.queued",
        status: "started",
        outcome: "queued",
      };
      const terminal: AuditEventInput = {
        ...base,
        sourceId: "pgfacts-message-terminal",
        sourceSequence: 2,
        action: "message.outbound.finished",
        status: "succeeded",
        outcome: "sent",
      };
      expect(
        await executeOpenClawStateWorker(context, {
          type: "audit.writer.process",
          input: [
            { type: "record-execution-identity", work: { kind: "capture", envelope } },
            { type: "record-event", eventId: "pgfacts-progress", input: progress },
            { type: "record-event", eventId: "pgfacts-terminal", input: terminal },
          ],
        }),
      ).toEqual([{ status: "settled" }, { status: "settled" }, { status: "settled" }]);
      expect(rows("SELECT source_id, outcome FROM outbound_message_progress")).toContainEqual({
        source_id: "pgfacts-message",
        outcome: "queued",
      });
      expect(rows("SELECT * FROM outbound_message_execution_bindings")).toContainEqual({
        event_id: "pgfacts-terminal",
        context_id: envelope.contextId,
        execution_id: envelope.executionId,
        run_id: envelope.runId,
      });
    });

    it("retains cron execution metadata through its production state command", async () => {
      const context = captureOpenClawStateWorkerContext();
      expect(
        await executeOpenClawStateWorker(context, {
          type: "cron.bindReceiptExecution",
          input: {
            receiptId: "pgfacts-receipt",
            binding: { contextId: "pgfacts-cron-context", executionId: "pgfacts-cron-execution" },
          },
        }),
      ).toBe(true);
      expect(rows("SELECT * FROM execution_owner_lifecycle_bindings")).toContainEqual({
        owner_kind: "cron",
        owner_id: "pgfacts-receipt",
        context_id: "pgfacts-cron-context",
        execution_id: "pgfacts-cron-execution",
      });
    });
  },
);
