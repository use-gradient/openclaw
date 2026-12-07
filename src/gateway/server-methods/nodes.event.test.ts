import { randomUUID } from "node:crypto";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { McpServer } from "@modelcontextprotocol/server";
import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { startMcpHttpFixture } from "../../agents/agent-bundle-mcp-lifecycle.test-support.js";
import { createMcpClientElicitationHandler } from "../../agents/mcp-client-elicitation.js";
import {
  NODE_MCP_ELICITATION_CAPABILITY,
  NODE_MCP_TOOLS_CALL_COMMAND,
} from "../../infra/node-commands.js";
import type { NodeHostClient } from "../../node-host/client.js";
import { coerceNodeInvokePayload } from "../../node-host/invoke-payload.js";
import { handleInvoke } from "../../node-host/invoke.js";
import { startNodeHostMcpManager } from "../../node-host/mcp.js";
import { nodeEventHandlers } from "./nodes.event.js";
import { NodeEventHarness } from "./nodes.event.test-support.js";
import { handleNodeInvokeResult } from "./nodes.handlers.invoke-result.js";
import { expectNodeReply, invokeNodeRequest } from "./nodes.invoke.test-support.js";
import {
  adminRequestClient,
  callQuestionRpc,
  installQuestionTestHooks,
  manager as questions,
  requestParams,
} from "./question.test-support.js";

const { recordHostStatsMock } = vi.hoisted(() => ({ recordHostStatsMock: vi.fn() }));
vi.mock("../../infra/device-pairing-node.js", () => ({
  recordPairedNodeHostStats: recordHostStatsMock,
}));
afterEach(() => vi.restoreAllMocks());

it("keeps the accepted event result independent of persistence", async () => {
  const stats = { cpuCount: 2, memoryTotalBytes: 4096, memoryFreeBytes: 1024 };
  const hostStats = { ...stats, updatedAtMs: 1_250 };
  const persistence = createDeferred<boolean>();
  recordHostStatsMock.mockReset().mockReturnValue(persistence.promise);
  vi.spyOn(Date, "now").mockReturnValue(1_250);
  const h = new NodeEventHarness();
  const client = h.register("conn-1");
  const { broadcast } = h;
  const respond = await h.send(client, stats, "node.host.stats");

  const result = { ok: true, event: "node.host.stats", handled: true, reason: "updated" };
  // The RPC has already completed while its store write is still pending.
  expect(respond).toHaveBeenCalledExactlyOnceWith(true, result, undefined);
  expect(recordHostStatsMock).toHaveBeenCalledExactlyOnceWith({
    nodeId: "node-1",
    hostStats,
    expectedPairingGeneration: { nodeId: "node-1", key: h.binding.generation },
  });
  expect(broadcast).toHaveBeenCalledWith(
    "node.hostStats",
    { nodeId: "node-1", hostStats },
    { dropIfSlow: true },
  );
  persistence.reject(new Error("stats store unavailable"));
  await persistence.promise.catch(() => undefined);
  expect(respond).toHaveBeenCalledExactlyOnceWith(true, result, undefined);
});
const mcpQuestionCases = [
  ["Gateway", "granted"],
  ["Gateway", "grant retired"],
  ["Gateway", "pairing replaced"],
  ["Gateway", "legacy Gateway"],
  ["Gateway", "node opt-out"],
  ["worker", "granted"],
  ["worker", "grant retired"],
  ["worker", "turn ended"],
  ["worker", "pairing replaced"],
  ["worker", "execution only"],
] as const;

it("invalidates only the reporting node's inventory on state changes and connection retirement", async () => {
  const h = new NodeEventHarness();
  const first = h.register("conn-first");
  h.register("conn-other", "node-other");
  expectNodeReply(await h.send(first, { state: "locked" }), {
    ok: true,
    event: "node.desktop.availability",
    handled: true,
    reason: "updated",
  });
  expect(h.node()).toMatchObject({ desktopAvailability: { state: "locked" } });
  expect(h.nodeRegistry.get("node-other")).not.toHaveProperty("desktopAvailability");
  const unchanged = await h.send(first, { state: "locked" });
  expect(unchanged.mock.calls[0]?.[1]).toMatchObject({ handled: true, reason: "unchanged" });
  expect(h.changes()).toEqual([{ nodeId: "node-1" }]);

  const replacement = h.register("conn-replacement");
  expect(h.node()).not.toHaveProperty("desktopAvailability");
  expect(h.changes()).toHaveLength(2);
  const retiredCount = h.changes().length;
  expect(h.changes().at(-1)).toEqual({ nodeId: "node-1" });
  const stale = await h.send(first, { state: "locked" });
  expect(stale.mock.calls[0]?.[0]).toBe(false);
  expect(h.nodeRegistry.unregister(first.connId)).toBeNull();
  expect(h.changes()).toHaveLength(retiredCount);
  await h.send(replacement, { state: "unlocked" });
  expect(h.changes()).toHaveLength(3);
  expect(h.nodeRegistry.unregister(replacement.connId)).toBe("node-1");
  expect(h.node()).toBeUndefined();
  expect(h.changes()).toHaveLength(4);
  expect(h.changes().at(-1)).toEqual({ nodeId: "node-1" });
});

it("rejects malformed states and attempts to supply another node identity", async () => {
  const h = new NodeEventHarness();
  const client = h.register("conn-1");
  for (const payload of [null, [], {}, { state: "idle" }, { state: "locked", nodeId: "other" }]) {
    const respond = await h.send(client, payload);
    expect(respond.mock.calls[0]?.[1]).toMatchObject({
      handled: false,
      reason: "invalid_payload",
    });
  }
  expect(h.node()).not.toHaveProperty("desktopAvailability");
  expect(h.changes()).toEqual([]);
});

it.each(["replaced", "closed"])(
  "rejects an event whose connection is %s while pairing validation is pending",
  async (retirement) => {
    const h = new NodeEventHarness();
    const client = h.register("conn-first");
    const pending = createDeferred<typeof h.binding>();
    h.resolvePairing.mockReturnValueOnce(pending.promise);
    const receipt = h.send(client, { state: "locked" });
    await vi.waitFor(() => expect(h.resolvePairing).toHaveBeenCalledOnce());
    const replacement = retirement === "replaced" ? h.register("conn-replacement") : undefined;
    if (!replacement) {
      Object.defineProperty(client.socket, "readyState", { value: 3 });
    }
    pending.resolve(h.binding);
    const response = (await receipt).mock.calls[0];
    if (replacement) {
      expect(response?.[0]).toBe(false);
    } else {
      expect(response?.[1]).toMatchObject({ handled: false, reason: "stale_connection" });
    }
    expect(h.node()).not.toHaveProperty("desktopAvailability");
    expect(h.changes()).toEqual([]);
    if (!replacement) {
      return;
    }
    await h.send(replacement, { state: "unlocked" });
    expect(h.changes()).toHaveLength(1);
    h.nodeRegistry.invalidateConnectionForPairingChange(replacement.connId);
    expect(h.changes()).toHaveLength(2);
    expect(h.changes().at(-1)).toEqual({ nodeId: "node-1" });
    expect((await h.send(replacement, { state: "locked" })).mock.calls[0]?.[0]).toBe(false);
  },
);
it("preserves app presence on Accessibility revocation and replaces system activity on fallback", async () => {
  const h = new NodeEventHarness();
  const client = h.register("conn-1");
  const node = h.node()!;
  node.declaredPermissions = { accessibility: true };
  h.nodeRegistry.updateSurface("node-1", { commands: [], permissions: { accessibility: true } });
  const clock = vi.spyOn(Date, "now");
  for (const [now, idleSeconds, source, lastActiveAtMs] of [
    [100_000, 0, undefined, 100_000],
    [105_000, 20, "app", 85_000],
    [106_000, 30, "app", 85_000],
  ] as const) {
    clock.mockReturnValue(now);
    await h.send(client, { idleSeconds, source }, "node.presence.activity");
    expect(h.active()).toMatchObject({
      lastActiveAtMs,
      presenceActivitySource: source ?? "system",
    });
  }
  h.nodeRegistry.updateSurface("node-1", { commands: [], permissions: { accessibility: false } });
  expect(h.active()?.lastActiveAtMs).toBe(85_000);
});

it.each([
  { source: "app", clientId: "openclaw-macos", platform: "darwin", accepted: true },
  { source: "app", clientId: "openclaw-macos", platform: "macOS 26.0.1", accepted: true },
  { source: "system", clientId: "openclaw-macos", platform: "darwin", accepted: false },
  { source: "app", clientId: "node-host", platform: "darwin", accepted: false },
  { source: "app", clientId: "openclaw-macos", platform: "linux", accepted: false },
])(
  "accepts only native Mac app activity without Accessibility ($source, $clientId, $platform)",
  async ({ source, clientId, platform, accepted }) => {
    const h = new NodeEventHarness();
    const client = h.register("conn-1", "node-1", clientId, platform);
    const respond = await h.send(client, { idleSeconds: 0, source }, "node.presence.activity");
    expect(respond.mock.calls[0]?.[1]).toMatchObject({ handled: accepted });
    expect(h.active()?.nodeId).toBe(accepted ? "node-1" : undefined);
  },
);
