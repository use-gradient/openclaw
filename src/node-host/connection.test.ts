import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GATEWAY_SERVER_CAPS } from "../../packages/gateway-protocol/src/schema/frames.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { GatewayClientRequestError } from "../gateway/client.js";
import {
  NODE_RUNNER_INVENTORY_UPDATE_METHOD,
  NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE,
  parseNodeRunnerInventoryDeclaration,
  resolveNodeWorkerLaunchToolNames,
} from "../infra/node-runner-inventory.js";
import { NODE_HOST_STATS_EVENT, NODE_HOST_STATS_INTERVAL_MS } from "../shared/node-host-stats.js";
import { createNodeInvokeResponder } from "./client.js";
import { startNodeHostConnection } from "./connection.js";
import * as hostStats from "./host-stats.js";

const connections: ReturnType<typeof startNodeHostConnection>[] = [];
const stats = { cpuCount: 8, memoryTotalBytes: 100, memoryFreeBytes: 50 };
const gateway = { url: "wss://gateway.example.test", protocol: 4, capabilities: [] };
const launchDeclaration = (launchToolNames: unknown) => ({
  protocolFeatures: [NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE],
  workerHost: { enabled: true, capacity: { total: 2, available: 2 }, launchToolNames },
});

it.each([
  {
    declared: undefined,
    expected:
      "read write edit apply_patch exec process browser computer skill_workshop sessions_spawn sessions_send portal".split(
        " ",
      ),
  },
  {
    declared: ["presence", "future_tool", "portal", "read"],
    expected: ["presence", "future_tool", "portal", "read"],
  },
  { declared: [], expected: [] },
])(
  "preserves declared launch names or the published 2026.9.6 vocabulary ($declared)",
  ({ declared, expected }) => {
    const parsed = parseNodeRunnerInventoryDeclaration(launchDeclaration(declared));
    if (!parsed || !("workerHost" in parsed)) {
      throw new Error("Expected the supervisor declaration to parse");
    }
    const names = resolveNodeWorkerLaunchToolNames(parsed.workerHost);
    expect(names).toEqual(expected);
    if (!declared) {
      expect(names).not.toContain("presence");
      expect(resolveNodeWorkerLaunchToolNames(undefined)).toEqual(names);
      expect(resolveNodeWorkerLaunchToolNames({ enabled: false })).toEqual(names);
    }
  },
);

it.each([
  { reason: "non-array", value: "read" },
  { reason: "duplicate", value: ["read", "read"] },
  { reason: "non-string", value: [1] },
  { reason: "empty name", value: [""] },
  { reason: "oversized name", value: ["x".repeat(65)] },
  { reason: "oversized array", value: Array.from({ length: 65 }, (_, index) => `tool_${index}`) },
])("rejects the whole worker declaration for $reason launch names", ({ value }) => {
  expect(parseNodeRunnerInventoryDeclaration(launchDeclaration(value))).toBeNull();
});

it.each([
  { reconnectAfterFailure: false, fails: false },
  { reconnectAfterFailure: false, fails: true },
  { reconnectAfterFailure: true, fails: false },
  { reconnectAfterFailure: true, fails: true },
])(
  "joins disconnect cleanup before reconnect publication (already failed=$reconnectAfterFailure, fails=$fails)",
  async ({ reconnectAfterFailure, fails }) => {
    const { connection, request, runtime } = startConnectionFixture();
    const retirement = createDeferred();
    const retry = createDeferred();
    runtime.cancelAll.mockReturnValueOnce(retirement.promise);
    if (reconnectAfterFailure) {
      runtime.cancelAll.mockReturnValueOnce(retry.promise);
    } else if (fails) {
      runtime.cancelAll.mockRejectedValueOnce(new Error("idle retirement retry failed"));
    }
    const replacement = { request: vi.fn().mockResolvedValue({}) };
    const retired = { request: vi.fn().mockResolvedValue({}) };
    try {
      connection.connect(gateway);
      connection.disconnect();
      if (reconnectAfterFailure) {
        const rejected = expect(retirement.promise).rejects.toThrow("idle retirement failed");
        retirement.reject(new Error("idle retirement failed"));
        await rejected;
      }
      const callsBefore = request.mock.calls.length;
      connection.connect(gateway, reconnectAfterFailure ? retired : undefined);
      connection.connect(gateway, replacement);
      if (reconnectAfterFailure) {
        await vi.advanceTimersByTimeAsync(0);
        expect(runtime.cancelAll).toHaveBeenCalledTimes(2);
        expect(retired.request).not.toHaveBeenCalled();
        expect(replacement.request).not.toHaveBeenCalled();
      }
      expect(request).toHaveBeenCalledTimes(callsBefore);
      expect(replacement.request).not.toHaveBeenCalled();
      const pending = reconnectAfterFailure ? retry : retirement;
      if (fails) {
        pending.reject(new Error("idle retirement failed"));
      } else {
        pending.resolve();
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.cancelAll).toHaveBeenCalledTimes(reconnectAfterFailure || fails ? 2 : 1);
      expect(request).toHaveBeenCalledTimes(callsBefore);
      expect(retired.request).not.toHaveBeenCalled();
      if (fails) {
        expect(replacement.request).not.toHaveBeenCalled();
      } else {
        expect(replacement.request).toHaveBeenCalledWith(
          NODE_RUNNER_INVENTORY_UPDATE_METHOD,
          expect.objectContaining({ workerHost: { enabled: false } }),
        );
      }
    } finally {
      retirement.resolve();
      retry.resolve();
    }
  },
);

function startConnectionFixture() {
  const request = vi.fn().mockResolvedValue({ ok: true, handled: false });
  const runtime = {
    invoke: vi.fn(),
    handleInput: vi.fn(),
    cancel: vi.fn(),
    cancelAll: vi.fn<() => Promise<void>>(async () => undefined),
    setLocalMcpAllowed: vi.fn(),
    updateGatewayConnection: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
  };
  type Prepared = Parameters<typeof startNodeHostConnection>[0]["prepared"];
  const start = vi.fn<Prepared["start"]>(() => runtime);
  const prepared: Prepared = {
    manifest: { commands: [], caps: [], pathEnv: "/bin" },
    initialInventory: { skills: [], pluginTools: [] },
    start,
  };
  const writeStderrLine = vi.fn();
  const connection = startNodeHostConnection({
    prepared,
    client: { request },
    onManifestChanged: vi.fn(),
    writeStderrLine,
  });
  connections.push(connection);
  const publications = () => request.mock.calls.filter(([method]) => method === "node.event");
  const inventory = () =>
    request.mock.calls.findLast(([method]) => method === NODE_RUNNER_INVENTORY_UPDATE_METHOD)?.[1];
  return {
    connection,
    request,
    publications,
    inventory,
    writeStderrLine,
    callbacks: start.mock.calls[0]![0],
    prepared,
    runtime,
  };
}

function runnerPublications(request: ReturnType<typeof startConnectionFixture>["request"]) {
  return request.mock.calls.filter(([method]) => method === NODE_RUNNER_INVENTORY_UPDATE_METHOD);
}

it("sends permission details only while the connected Gateway advertises support", async () => {
  const { connection, request, callbacks } = startConnectionFixture();
  const response = createNodeInvokeResponder(callbacks.client, {
    id: "screen-capture",
    nodeId: "test-mac",
    command: "system.run",
  });
  const failure = {
    ok: false,
    error: {
      code: "PERMISSION_MISSING",
      message: "PERMISSION_MISSING: screenRecording",
      details: { capabilities: ["screenRecording"], state: "not-determined" as const },
    },
  };
  const legacyResult = {
    id: "screen-capture",
    nodeId: "test-mac",
    ok: false,
    error: { code: "PERMISSION_MISSING", message: "PERMISSION_MISSING: screenRecording" },
  };
  connection.connect({
    ...gateway,
    capabilities: [GATEWAY_SERVER_CAPS.NODE_PERMISSION_ERRORS],
  });
  await response.send(failure);
  expect(request).toHaveBeenLastCalledWith("node.invoke.result", {
    ...legacyResult,
    error: failure.error,
  });
  connection.disconnect();
  connection.connect(gateway);
  await vi.advanceTimersByTimeAsync(0);
  await response.send(failure);
  expect(request).toHaveBeenLastCalledWith("node.invoke.result", legacyResult);
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(hostStats, "sampleNodeHostStats").mockReturnValue(stats);
});

afterEach(async () => {
  try {
    for (const connection of connections.splice(0)) {
      await connection.close();
    }
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

it.each(["disconnect", "close", "manifest"] as const)(
  "publishes immediately and every minute until %s retires the connection",
  async (retire) => {
    const { connection, publications, callbacks, prepared } = startConnectionFixture();
    expect(publications()).toEqual([]);
    connection.connect(gateway);
    expect(publications()).toEqual([
      ["node.event", { event: NODE_HOST_STATS_EVENT, payloadJSON: JSON.stringify(stats) }],
    ]);
    await vi.advanceTimersByTimeAsync(NODE_HOST_STATS_INTERVAL_MS - 1);
    expect(publications()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(publications()).toHaveLength(2);
    if (retire === "manifest") {
      callbacks.onManifestChanged?.(prepared.manifest);
    } else {
      await connection[retire]();
    }
    await vi.advanceTimersByTimeAsync(NODE_HOST_STATS_INTERVAL_MS * 2);
    expect(publications()).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("logs failures once per connection, redacts secrets, and waits for the next cadence", async () => {
  const { connection, request, publications, writeStderrLine } = startConnectionFixture();
  request.mockImplementation(async (method) => {
    if (method === "node.event") {
      throw new Error("publish unavailable password=fixture-secret");
    }
    return {};
  });
  connection.connect(gateway);
  await vi.advanceTimersByTimeAsync(0);
  expect(writeStderrLine).toHaveBeenCalledOnce();
  expect(writeStderrLine.mock.calls[0]?.[0]).toContain("node host stats publish failed:");
  expect(writeStderrLine.mock.calls[0]?.[0]).not.toContain("fixture-secret");
  await vi.advanceTimersByTimeAsync(NODE_HOST_STATS_INTERVAL_MS * 2);
  expect(publications()).toHaveLength(3);
  expect(writeStderrLine).toHaveBeenCalledOnce();
  connection.connect(gateway);
  await vi.advanceTimersByTimeAsync(0);
  expect(writeStderrLine).toHaveBeenCalledTimes(2);
});

it("fences late failures and sends replacement samples only through the new client", async () => {
  const { connection, request, publications, writeStderrLine } = startConnectionFixture();
  let rejectOld!: (error: Error) => void;
  request.mockImplementation((method) =>
    method === "node.event"
      ? new Promise((_resolve, reject) => {
          rejectOld = reject;
        })
      : Promise.resolve({}),
  );
  const replacementRequest = vi.fn().mockResolvedValue({});
  connection.connect(gateway);
  connection.connect(gateway, { request: replacementRequest });
  rejectOld(new Error("retired request failed"));
  await vi.advanceTimersByTimeAsync(NODE_HOST_STATS_INTERVAL_MS);
  expect(writeStderrLine).not.toHaveBeenCalled();
  expect(publications()).toHaveLength(1);
  expect(replacementRequest.mock.calls.filter(([method]) => method === "node.event")).toHaveLength(
    2,
  );
});

it("logs runner publication failure changes while continuing retries through recovery", async () => {
  const { connection, request, writeStderrLine } = startConnectionFixture();
  const approvalMessage = "runner capability surface is awaiting operator approval";
  let failure: string | undefined = approvalMessage;
  request.mockImplementation(async (method) => {
    if (method === NODE_RUNNER_INVENTORY_UPDATE_METHOD && failure) {
      throw new GatewayClientRequestError({ code: "UNAVAILABLE", message: failure });
    }
    return {};
  });
  const publications = () => runnerPublications(request);
  connection.connect(gateway);
  await vi.advanceTimersByTimeAsync(0);
  expect(writeStderrLine).toHaveBeenCalledExactlyOnceWith(
    `node host runner inventory publish failed: GatewayClientRequestError: ${approvalMessage}`,
  );
  for (const delay of [250, 500, 1_000, 2_000, 4_000, 5_000, 5_000]) {
    const before = publications().length;
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(publications()).toHaveLength(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(publications()).toHaveLength(before + 1);
    expect(writeStderrLine).toHaveBeenCalledOnce();
  }

  failure = "Gateway unavailable";
  await vi.advanceTimersByTimeAsync(5_000);
  expect(writeStderrLine).toHaveBeenCalledTimes(2);
  expect(writeStderrLine).toHaveBeenLastCalledWith(
    "node host runner inventory publish failed: GatewayClientRequestError: Gateway unavailable",
  );

  failure = undefined;
  await vi.advanceTimersByTimeAsync(5_000);
  const recoveredPublications = publications().length;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(publications()).toHaveLength(recoveredPublications);

  failure = "Gateway unavailable";
  connection.refreshRunnerInventory();
  await vi.advanceTimersByTimeAsync(0);
  expect(writeStderrLine).toHaveBeenCalledTimes(3);

  connection.disconnect();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(writeStderrLine).toHaveBeenCalledTimes(3);
  connection.connect(gateway);
  await vi.advanceTimersByTimeAsync(0);
  expect(writeStderrLine).toHaveBeenCalledTimes(4);
});

it("refreshes acknowledged runner facts that never offer worker hosting", async () => {
  const { connection, request, inventory } = startConnectionFixture();
  connection.connect(gateway);
  await vi.advanceTimersByTimeAsync(0);
  const callsBefore = request.mock.calls.length;
  const timersBefore = vi.getTimerCount();
  connection.refreshRunnerInventory();
  await vi.advanceTimersByTimeAsync(0);
  expect(request.mock.calls.slice(callsBefore)).toEqual([
    [NODE_RUNNER_INVENTORY_UPDATE_METHOD, inventory()],
  ]);
  expect(inventory()).toEqual({
    protocolFeatures: [NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE],
    workerHost: { enabled: false },
  });
  expect(vi.getTimerCount()).toBe(timersBefore);
  connection.disconnect();
  connection.refreshRunnerInventory();
  expect(request).toHaveBeenCalledTimes(callsBefore + 1);
});

it.each(["resolve", "reject"] as const)(
  "retires in-flight runner publication before late %s",
  async (settle) => {
    const { connection, request } = startConnectionFixture();
    const previous = createDeferred<unknown>();
    let first = true;
    request.mockImplementation((method) => {
      if (method === NODE_RUNNER_INVENTORY_UPDATE_METHOD && first) {
        first = false;
        return previous.promise;
      }
      return Promise.resolve({});
    });
    const publications = () => runnerPublications(request);
    try {
      connection.connect(gateway);
      expect(publications()).toHaveLength(1);
      connection.refreshRunnerInventory();
      await vi.advanceTimersByTimeAsync(0);
      if (settle === "resolve") {
        previous.resolve({});
      } else {
        previous.reject(new Error("retired publication rejected"));
      }
      await vi.advanceTimersByTimeAsync(5_000);
      // The retired state neither republishes its value nor retries after a late failure.
      expect(publications().map(([, params]) => params)).toEqual([
        expect.objectContaining({ workerHost: { enabled: false } }),
        expect.objectContaining({ workerHost: { enabled: false } }),
      ]);
    } finally {
      previous.resolve({});
    }
  },
);

it("keeps refreshed publication on its replacement connection despite an old acknowledgment", async () => {
  const { connection, request } = startConnectionFixture();
  const previous = createDeferred<unknown>();
  request.mockImplementation((method) =>
    method === NODE_RUNNER_INVENTORY_UPDATE_METHOD ? previous.promise : Promise.resolve({}),
  );
  const replacementRequest = vi.fn().mockResolvedValue({});
  try {
    connection.connect(gateway);
    connection.refreshRunnerInventory();
    connection.connect(gateway, { request: replacementRequest });
    await vi.advanceTimersByTimeAsync(0);
    connection.refreshRunnerInventory();
    previous.resolve({});
    await vi.advanceTimersByTimeAsync(5_000);
    expect(runnerPublications(request)).toHaveLength(2);
    expect(runnerPublications(replacementRequest)).toHaveLength(2);
  } finally {
    previous.resolve({});
  }
});
