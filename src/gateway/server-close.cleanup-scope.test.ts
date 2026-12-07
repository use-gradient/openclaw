import "./server-worker-free.test-support.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createServer } from "node:http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createOwnedInstance } from "../plugins/plugin-instance.test-support.js";
import { retainGatewayPluginMetadata } from "../plugins/plugin-metadata-lifecycle.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { getPluginLoaderCacheState } from "../plugins/registry-lifecycle.js";
import {
  createPluginRegistryOwner,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import { runWithProcessCleanupBudget } from "../process/supervisor/cleanup-budget.js";
import { trackAsyncWork } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveGlobalMap } from "../shared/global-singleton.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { sleep } from "../utils/sleep.js";
import { completeGatewayClose, prepareGatewayClose } from "./server-close.js";
import { createGatewayCloseTestDepsFactory } from "./server-close.test-support.js";
import { GatewayConnectionWork } from "./server-connection-work.js";

const sharedStateLifecycle = resolveGlobalMap<string, boolean>(
  Symbol("gateway-close-cleanup-shared-state"),
  "shared-state",
);

const createGatewayCloseTestDeps = createGatewayCloseTestDepsFactory({
  disposeAllBundleLspRuntimes: async () => {},
  stopGmailWatcher: async () => {},
  disposeAllCodeModeRuns: async () => {},
  closeProviderTransportDispatcherPool: async () => {},
  drainRetainedEmbeddingProviders: async () => {},
});

function closeGateway(
  params = createGatewayCloseTestDeps(),
  options: Parameters<typeof prepareGatewayClose>[1] = { reason: "test" },
) {
  return prepareGatewayClose(params, options).then((preparation) =>
    completeGatewayClose(params, preparation),
  );
}

beforeEach(() => {
  sharedStateLifecycle.set("open", true);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetPluginRuntimeStateForTest();
});

it.each(
  ["session persistence", "subagent settlement"].flatMap((step) =>
    ["rejected", "slow", "timed out"].map((outcome) => ({ step, outcome })),
  ),
)("closes its listener and resources after $step $outcome", async ({ step, outcome }) => {
  const { listener, releaseListener, claim } = await reserveTestPortListener({
    offsets: [0],
    createListener: () => createServer(),
  });
  const committed = createDeferredCore();
  const settle = async (signal?: AbortSignal) => {
    if (outcome === "rejected") {
      throw new Error("store refused");
    }
    await committed.promise;
    signal?.throwIfAborted();
  };
  const marker = step === "session persistence";
  const params = createGatewayCloseTestDeps({
    httpServer: listener,
    channelIds: ["telegram"],
    persistRunningSessionsForRestart: marker ? settle : () => sleep(500),
    terminateRunningSubagentsForShutdown: marker ? undefined : settle,
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  const markerOverrun = marker && outcome === "timed out";
  const closing = runWithProcessCleanupBudget(
    { deadline: performance.now() + (markerOverrun ? 85_000 : 3_000), warn() {} },
    () => closeGateway(params).catch((error: unknown) => error),
  );
  try {
    await vi.advanceTimersByTimeAsync(500);
    await vi.advanceTimersByTimeAsync(
      markerOverrun ? 9_500 : outcome === "timed out" ? 2_500 : 1_500,
    );
    committed.resolve();
    const expected =
      outcome === "rejected"
        ? "store refused"
        : `Shutdown ${step} did not settle within ${marker ? 10_000 : 2_500}ms`;
    expect(await closing).toMatchObject(
      outcome === "slow" ? { warnings: [] } : new Error(expected),
    );
    expect(listener.listening).toBe(false);
    expect(params.stopChannel).toHaveBeenCalledWith("telegram");
    expect(sharedStateLifecycle.size).toBe(0);
  } finally {
    committed.resolve();
    vi.useRealTimers();
    if (listener.listening) {
      await releaseListener();
    }
    await claim.release();
  }
});

it("owns plugin cleanup and its descendants after the requesting connection drains", async () => {
  const connectionWork = new GatewayConnectionWork();
  const requestContext = connectionWork.run(() => AsyncLocalStorage.snapshot());
  await connectionWork.drain();
  const entered = createDeferredCore();
  const release = createDeferredCore();
  const completed = vi.fn();
  const { registry, record, instance } = createOwnedInstance("drain-cleanup");
  const cleanup = vi.fn(async () => {
    await trackAsyncWork(async () => {});
    void trackAsyncWork(async () => {
      entered.resolve();
      await release.promise;
      expect(sharedStateLifecycle.has("open")).toBe(true);
      completed();
    });
  });
  registry.runtimeLifecycles.push({
    pluginId: record.id,
    pluginName: record.name,
    source: "drain-cleanup-fixture",
    lifecycle: { id: "async-cleanup", cleanup },
  });
  const metadata = retainGatewayPluginMetadata(createTestGatewayScheduler());
  getPluginLoaderCacheState().set("drain-cleanup", registry);
  const servingRegistry = createEmptyPluginRegistry();
  setActivePluginRegistry(servingRegistry);
  const owner = createPluginRegistryOwner(servingRegistry);
  const params = createGatewayCloseTestDeps({
    closePluginRegistry: owner.close,
    pluginMetadata: metadata,
  });
  const closing = requestContext(() =>
    closeGateway(params, { restartExpectedMs: 0, drainTimeoutMs: 0 }),
  );
  try {
    await Promise.race([entered.promise, closing]);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(sharedStateLifecycle.has("open")).toBe(true);
    release.resolve();
    await expect(closing).resolves.toMatchObject({ warnings: [] });
    expect(instance.lifecycle.signal.aborted).toBe(true);
    expect(completed).toHaveBeenCalledOnce();
    expect(sharedStateLifecycle.size).toBe(0);
  } finally {
    release.resolve();
    await closing.catch(() => {});
  }
});
