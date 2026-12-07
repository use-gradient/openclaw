import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { EmbeddedAgentQueueHandle } from "../../agents/embedded-agent-runner/run-state.js";
import {
  attachActiveEmbeddedRun,
  detachActiveEmbeddedRun,
  resolveActiveEmbeddedRunOwnerByRunId,
} from "../../agents/embedded-agent-runner/runs.js";
import { createSubagentRunRecord } from "../../agents/subagent-test-fixtures.test-helpers.js";
import {
  areDiagnosticsEnabledForProcess,
  onDiagnosticEvent,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
} from "../../infra/diagnostic-events.js";
import { getDiagnosticSessionState } from "../../logging/diagnostic-session-state.js";
import {
  startGatewayDiagnosticHeartbeat,
  stopGatewayDiagnosticHeartbeat,
} from "../../logging/diagnostic.js";
import { resetDiagnosticStateForTest } from "../../logging/diagnostic.test-support.js";
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import { listActiveSessionRunKeys } from "../../sessions/session-controller.queries.js";
import { type RpcSourceRef } from "../../sessions/session-controller.rpc-sources.js";
import { rpcSourceTesting } from "../../sessions/session-lifecycle-admission.test-support.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../../test-utils/gateway-scheduler-clock.js";
import { withPluginSubagentTestState } from "./agent.spawned-child.test-support.js";
import {
  getAgentTestMocks,
  invokeAgent,
  makeContext,
  prime,
  waitForAssertion,
} from "./agent.test-harness.js";

const mocks = getAgentTestMocks();

function mockCompletedRun(sessionKey: string): void {
  const run = createSubagentRunRecord({
    runId: "previous-run",
    childSessionKey: sessionKey,
    execution: { status: "terminal", endedAt: 3 },
  });
  mocks.getLatestSubagentRunByChildSessionKey.mockReturnValueOnce(run);
  mocks.getLatestLiveSubagentRunByChildSessionKey.mockReturnValue(run);
}

function expectReactivationFailure(respond: ReturnType<typeof vi.fn>, runId: string): void {
  expect(mocks.replaceSubagentRunAfterSteer).toHaveBeenCalledOnce();
  expect(respond).toHaveBeenCalledWith(
    false,
    { runId, status: "error", summary: "reactivate boom" },
    { code: "UNAVAILABLE", message: "reactivate boom" },
    { runId, error: "reactivate boom" },
  );
}

export function registerAgentPreDispatchFailureTests() {
  it("retires stale processing when an admitted replacement fails before native startup", async () => {
    const diagnosticsEnabled = areDiagnosticsEnabledForProcess();
    setDiagnosticsEnabledForProcess(true);
    try {
      await withPluginSubagentTestState("openclaw-pre-native-idle-", async () => {
        const sessionKey = "agent:main:main";
        const sessionId = "pre-native-idle-session";
        const runId = "pre-native-idle-next";
        const priorRunId = "pre-native-idle-prior";
        prime(sessionId);
        const prior = createReplyOperation({ sessionKey, sessionId, resetTriggered: false });
        const handle: EmbeddedAgentQueueHandle = {
          kind: "embedded",
          runId: priorRunId,
          queueMessage: async () => {},
          isStreaming: () => false,
          isAbortable: () => false,
          isCompacting: () => false,
          abort: () => {},
        };
        const attachment = attachActiveEmbeddedRun(
          sessionId,
          handle,
          sessionKey,
          undefined,
          undefined,
          prior,
        );
        const clock = createGatewaySchedulerClock(Date.now());
        const scheduler = createTestGatewayScheduler(clock.clock);
        let stuckCount = 0;
        const unsubscribe = onDiagnosticEvent((event) => {
          if (event.type === "session.stuck" && event.sessionKey === sessionKey) {
            stuckCount += 1;
          }
        });
        try {
          expect(getDiagnosticSessionState({ sessionKey, sessionId })).toMatchObject({
            state: "processing",
            queueDepth: 0,
          });
          expect(resolveActiveEmbeddedRunOwnerByRunId(priorRunId)).toBeDefined();
          prior.complete();
          mocks.agentCommand.mockImplementationOnce(() => {
            // Command startup follows withSessionTurn; its exact replacement owns admission.
            const operation = rpcSourceTesting.get(runId)?.input.claim?.operation;
            expect(operation).toBeDefined();
            expect(operation).not.toBe(prior);
            expect(listActiveSessionRunKeys()).toContain(sessionKey);
            detachActiveEmbeddedRun(
              sessionId,
              handle,
              sessionKey,
              undefined,
              "run_completed",
              attachment,
            );
            throw new Error("pre-native command failed");
          });
          const respond = vi.fn();
          await invokeAgent(
            { message: "continue", agentId: "main", sessionKey, idempotencyKey: runId },
            { context: makeContext(), reqId: runId, respond },
          );
          await waitForAssertion(() => {
            expect(respond).toHaveBeenCalledWith(
              false,
              expect.objectContaining({
                runId,
                status: "error",
                summary: "pre-native command failed",
              }),
              expect.objectContaining({
                code: "UNAVAILABLE",
                message: "pre-native command failed",
              }),
              expect.anything(),
            );
            expect(listActiveSessionRunKeys()).not.toContain(sessionKey);
          });
          expect(mocks.agentCommand).toHaveBeenCalledOnce();
          expect(resolveActiveEmbeddedRunOwnerByRunId(priorRunId)).toBeUndefined();
          // Direct Gateway admission has no channel message counter to clean up.
          expect(getDiagnosticSessionState({ sessionKey, sessionId })).toMatchObject({
            state: "idle",
            queueDepth: 0,
          });
          startGatewayDiagnosticHeartbeat(
            scheduler,
            { diagnostics: { enabled: true } },
            {
              sampleLiveness: () => null,
              startupGraceMs: 0,
              testTimings: { stuckSessionWarnMs: 30_000, stuckSessionAbortMs: 60_000 },
            },
          );
          await clock.advanceBy(30_000);
          await clock.advanceBy(30_000);
          await waitForDiagnosticEventsDrained();
          expect(stuckCount).toBe(0);
        } finally {
          unsubscribe();
          stopGatewayDiagnosticHeartbeat();
          await scheduler.stop();
          detachActiveEmbeddedRun(
            sessionId,
            handle,
            sessionKey,
            undefined,
            "run_completed",
            attachment,
          );
          prior.complete();
          resetDiagnosticStateForTest();
        }
      });
    } finally {
      setDiagnosticsEnabledForProcess(diagnosticsEnabled);
    }
  });

  it("keeps pre-dispatch reactivation with its runtime", async () => {
    await withPluginSubagentTestState("openclaw-reactivation-owner-", async () => {
      prime("reactivation-session");
      mockCompletedRun("agent:main:main");
      mocks.replaceSubagentRunAfterSteer.mockImplementationOnce(() => {
        throw new Error("reactivate boom");
      });

      const context = makeContext();
      const runId = "idem-abort-reactivation-fails";
      const terminal = createDeferred();
      let source: RpcSourceRef | undefined;
      const respond = vi.fn((_ok, payload, error) => {
        if (
          error ||
          payload?.status === "ok" ||
          payload?.status === "error" ||
          payload?.status === "timeout"
        ) {
          terminal.resolve();
        }
      });
      try {
        await invokeAgent(
          {
            message: "hi",
            agentId: "main",
            sessionKey: "agent:main:main",
            idempotencyKey: runId,
          },
          { context, reqId: runId, respond },
        );
        source ??= rpcSourceTesting.get(runId);
        await terminal.promise;
        await source?.input.settlement.promise;

        expect(rpcSourceTesting.has(runId)).toBe(false);
        expect(mocks.agentCommand).not.toHaveBeenCalled();
        expectReactivationFailure(respond, runId);
      } finally {
        await source?.input.settlement.promise;
      }
    });
  });
}
