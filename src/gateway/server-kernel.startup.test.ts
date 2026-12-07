import { setTimeout as delay } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import { resolveCronStoreKeyAsync } from "../cron/store/paths.js";
import { getPairedDevice, withPairedDeviceRecords } from "../infra/device-pairing.js";
import { getActiveGatewayRootWorkCount } from "../process/gateway-work-admission.js";
import { getActiveSecretsRuntimeConfigSnapshot } from "../secrets/runtime-state.js";
import * as stateReads from "../state/openclaw-state-db-readonly.js";
import { getDeterministicFreePortBlock } from "../test-utils/ports.js";
import { CLI_DEFAULT_OPERATOR_SCOPES } from "./method-scopes.js";
import * as coreRuntime from "./server-core-runtime.js";
import { dispatchGatewayRequestInProcess } from "./server-in-process-dispatch.js";
import { closeKernelFixture, createKernelFixture } from "./server-kernel.fixture-test-support.js";
import { createGatewayKernel } from "./server-kernel.js";
import * as lifecycleRuntime from "./server-lifecycle.js";
import { createSyntheticPluginRuntimeClient } from "./server-plugin-runtime-client.js";
import type { GatewaySessionRow } from "./session-utils.types.js";

it.each([false, true])(
  "services queued tasks after preparing shutdown (cancel: %s)",
  async (cancel) => {
    const port = await getDeterministicFreePortBlock({ offsets: [0] });
    const token = "gateway-startup-fairness-token-1234567890";
    const { state, open } = await createKernelFixture("gateway-startup-fairness", {
      port,
      token,
      layout: "home",
      scenario: "gateway-loopback",
      gateway: { port, token },
    });
    const events: string[] = [];
    const prepareLifecycle = lifecycleRuntime.prepareGatewayLifecycle;
    const startCore = coreRuntime.startGatewayCoreRuntime;
    let kernel: Awaited<ReturnType<typeof createGatewayKernel>> | undefined;
    let pendingTask: Promise<void> | undefined;
    vi.spyOn(lifecycleRuntime, "prepareGatewayLifecycle").mockImplementation(async (params) => {
      const prepared = await prepareLifecycle(params);
      events.push("shutdown prepared");
      // Queue in the kernel's timer phase; message-port ordering relative to timers varies.
      pendingTask = delay(0).then(async () => {
        events.push("queued task");
        if (cancel) {
          await prepared.prepareClose();
        }
      });
      void pendingTask.catch(() => {});
      return prepared;
    });
    const start = vi
      .spyOn(coreRuntime, "startGatewayCoreRuntime")
      .mockImplementation(async (params) => {
        events.push("core startup");
        return await startCore(params);
      });
    await runQaGatewayFixture(
      async () => {
        const startup = open().then((created) => {
          kernel = created;
          return created;
        });
        if (cancel) {
          await expect(startup).rejects.toThrow();
          expect(start).not.toHaveBeenCalled();
          expect(events).toEqual(["shutdown prepared", "queued task"]);
          expect(getActiveGatewayRootWorkCount()).toBe(0);
          expect(getActiveSecretsRuntimeConfigSnapshot()).toBeNull();
        } else {
          kernel = await startup;
          expect(events).toEqual(["shutdown prepared", "queued task", "core startup"]);
          expect(kernel.startupState.dispatchReady).toBe(false);
          expect(kernel.lifecycle.closePreludeStarted).toBe(false);
        }
      },
      () => pendingTask,
      () => kernel?.closeOnStartupFailure(),
      async () => {
        vi.restoreAllMocks();
        await state.cleanup();
      },
    );
  },
);

it("refreshes health from the cron partition currently published by the kernel", async () => {
  const fixture = await createKernelFixture("gateway-health-cron-partition", {
    layout: "home",
  });
  const { state } = fixture;
  let kernel: Awaited<ReturnType<typeof createGatewayKernel>> | undefined;
  const reads = vi.spyOn(stateReads, "executeExistingOpenClawStateRead");
  try {
    await fixture.configure({
      agents: {
        defaults: { systemAgent: { agentId: "main" } },
        entries: { main: {} },
      },
    });
    kernel = await fixture.open();
    const previous = kernel.runtimeState.cronState;
    const firstPartition = await resolveCronStoreKeyAsync(previous.storePath);
    const secondPartition = state.statePath("health-second-partition.json");
    reads.mockClear();
    const partitions = () =>
      reads.mock.calls.flatMap(([, command]) =>
        command.type === "automationProactive.jobs" ? [command.input.storeKey] : [],
      );
    const { gatewayRequestContext } = kernel;
    const refresh = () =>
      gatewayRequestContext.refreshHealthSnapshot({
        probe: false,
        includeSensitive: true,
      });
    await refresh();
    expect(partitions()).toEqual([firstPartition]);

    await previous.cron.start();
    reads.mockClear();
    for (let index = 0; index < 2; index += 1) {
      await refresh();
    }
    expect(partitions()).toEqual([]);

    // Hot reload uses this same owner publication; retained request contexts must follow it.
    kernel.kernel.swapCronState({
      ...previous,
      storePath: secondPartition,
      readHeartbeatSummary: undefined,
    });
    try {
      await refresh();
      expect(partitions()).toEqual([secondPartition]);
    } finally {
      kernel.kernel.swapCronState(previous);
    }
  } finally {
    await closeKernelFixture(kernel, state, () => reads.mockRestore());
  }
});
