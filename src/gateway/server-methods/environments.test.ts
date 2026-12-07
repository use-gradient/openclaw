import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  ErrorCodes,
  type EnvironmentsListResult,
} from "../../../packages/gateway-protocol/src/index.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { readDevicePairingNodeSnapshot } from "../../infra/device-pairing-store-readonly.js";
import { NODE_RUNNER_UPDATE_REQUIRED_ISSUE } from "../../infra/node-runner-inventory.js";
import { NODE_DESKTOP_STREAM_COMMAND } from "../../shared/node-desktop-stream.js";
import * as rfbProbe from "../desktop/rfb-probe.js";
import { collectNodeCatalogRuntimeState } from "../node-registry-private.js";
import { NodeRegistry } from "../node-registry.js";
import {
  callEnvironmentMethod as call,
  createDevicePairingNodeSnapshot,
  invokeEnvironment as invoke,
  mockContext,
  nodeCatalogState,
  pairedInventory,
  pairedNodeDevice,
  workerRecord,
  workerService,
} from "./environments.test-support.js";

vi.mock("../../infra/device-pairing-store-readonly.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/device-pairing-store-readonly.js")>()),
  readDevicePairingNodeSnapshot: vi.fn(),
}));

vi.mock("../../plugins/worker-profile-suggestions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/worker-profile-suggestions.js")>()),
  resolveSuggestedWorkerProfile: vi.fn(async () => undefined),
}));

vi.mock("../node-registry-private.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../node-registry-private.js")>()),
  collectNodeCatalogRuntimeState: vi.fn(),
}));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const NOW = 10_000;
const workerId = { environmentId: "worker-1" };
const createParams = { profileId: "development", idempotencyKey: "request-1" };
function rejectService(code: string, detail: string) {
  return vi.fn(async () => {
    throw Object.assign(new Error(detail), { code });
  });
}
function expectFailure(response: unknown[], code: string, message: string) {
  expect(response[0]).toBe(false);
  expect(response[2]).toEqual({ code, message });
}
let runtimeState: ReturnType<typeof collectNodeCatalogRuntimeState>;

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  runtimeState = nodeCatalogState();
  vi.mocked(collectNodeCatalogRuntimeState).mockReturnValue(runtimeState);
  vi.mocked(readDevicePairingNodeSnapshot).mockResolvedValue(pairedInventory());
});

afterEach(() => vi.restoreAllMocks());

it("probes disabled host setup only when requested without advertising or granting desktop access", async () => {
  const probe = vi.spyOn(rfbProbe, "probeRfbServer").mockResolvedValue({
    kind: "rfb",
    securityTypes: [30],
  });
  const [defaultOk, defaultPayload] = await call("environments.list", {});
  expect(defaultOk).toBe(true);
  expect(probe).not.toHaveBeenCalled();
  expect(defaultPayload).not.toHaveProperty("environments.0.desktopSetup");

  const [profilesOk, profilesPayload] = await call("environments.list", {
    projection: "profiles",
    includeDesktopSetup: true,
  });
  expect(profilesOk).toBe(true);
  expect(profilesPayload).toEqual({ environments: [] });
  expect(probe).not.toHaveBeenCalled();

  const [setupOk, setupPayload] = await call("environments.list", {
    includeDesktopSetup: true,
  });
  expect(setupOk).toBe(true);
  expect(setupPayload).toHaveProperty("environments.0.desktopSetup", { state: "ready" });
  expect(setupPayload).not.toHaveProperty("environments.0.desktop");
  expect(setupPayload).not.toHaveProperty("environments.1.desktopSetup");

  const observe = vi.fn();
  const result = await invoke(
    "desktop.observe",
    { source: { kind: "host" } },
    { ...mockContext(), hostDesktopService: { observe } },
  );
  expect(result[0]).toBe(false);
  expect(observe).not.toHaveBeenCalled();
});

it("projects live and offline node facts consistently through list and status", async () => {
  const probe = vi.spyOn(rfbProbe, "probeRfbServer");
  runtimeState.sessionHostNodeIds.add("node-live");
  runtimeState.workerSlotsByNodeId.set("node-live", { total: 2, available: 1 });
  runtimeState.workerBundleByNodeId.set("node-live", {
    status: "installed",
    version: "2026.8.9",
  });
  runtimeState.issuesByNodeId.set("node-live", [NODE_RUNNER_UPDATE_REQUIRED_ISSUE]);
  vi.mocked(readDevicePairingNodeSnapshot).mockResolvedValue(
    createDevicePairingNodeSnapshot([
      pairedNodeDevice("node-live", { commands: ["system.run"] }),
      pairedNodeDevice("node-never"),
      pairedNodeDevice(
        "node-lost",
        {
          displayName: "Lost Node",
          caps: ["screen"],
          commands: ["camera.snap"],
          sessionHost: true,
          lastConnectedAtMs: 1_000,
          lastDisconnectedAtMs: 4_000,
        },
        { lastSeenAtMs: 3_000, lastSeenReason: "silent_push" },
      ),
    ]),
  );
  const context = {
    ...mockContext(),
    getRuntimeConfig: () => ({
      desktop: { host: { enabled: true } },
      gateway: { nodes: { commands: { allow: [NODE_DESKTOP_STREAM_COMMAND] } } },
    }),
    nodeRegistry: Object.assign(new NodeRegistry(), {
      listConnectedForPairingStates: () => [
        {
          nodeId: "node-live",
          connId: "conn-live",
          client: { invalidated: false },
          displayName: "Live Node",
          platform: "ios",
          caps: ["camera"],
          commands: ["system.run"],
          connectedAtMs: 123,
          desktopAvailability: { state: "locked" },
        },
        {
          nodeId: "node-desktop",
          connId: "conn-desktop",
          client: { invalidated: false },
          platform: "linux",
          deviceFamily: "Linux",
          caps: [],
          commands: [NODE_DESKTOP_STREAM_COMMAND],
          connectedAtMs: 123,
        },
      ],
    }),
  };
  const [ok, payload] = await invoke("environments.list", { includeDesktopSetup: true }, context);
  expect(ok).toBe(true);
  const { environments }: EnvironmentsListResult = payload;
  const find = (id: string) => environments.find((entry) => entry.id === id);
  expect(find("gateway")).toMatchObject({ type: "local", desktop: true, sessionHost: true });
  expect(probe).not.toHaveBeenCalled();
  expect(find("gateway")).not.toHaveProperty("desktopSetup");
  expect(find("node:node-live")).toMatchObject({
    status: "available",
    platform: "ios",
    sessionHost: true,
    trust: "persistent",
    capabilities: ["camera", "system.run"],
    lastConnectedAtMs: 123,
    lastSeenAtMs: 123,
    lastSeenReason: "connect",
    desktopAvailability: { state: "locked" },
    workerSlots: { total: 2, available: 1 },
    workerBundle: { status: "installed", version: "2026.8.9" },
    issues: [NODE_RUNNER_UPDATE_REQUIRED_ISSUE],
  });
  expect(find("node:node-desktop")).toHaveProperty("desktop", true);
  expect(find("node:node-never")).toMatchObject({ status: "unavailable", sessionHost: false });
  expect(find("node:node-never")).not.toHaveProperty("lastConnectedAtMs");
  expect(find("node:node-lost")).toMatchObject({
    status: "unavailable",
    sessionHost: true,
    lastConnectedAtMs: 1_000,
    lastDisconnectedAtMs: 4_000,
    lastSeenAtMs: 3_000,
    lastSeenReason: "silent_push",
    capabilities: ["camera.snap", "screen"],
  });
  for (const entry of environments.filter((candidate) => candidate.id !== "node:node-live")) {
    expect(entry).not.toHaveProperty("desktopAvailability");
    expect(entry).not.toHaveProperty("workerSlots");
    expect(entry).not.toHaveProperty("issues");
  }
  expect(find("node:node-live")).not.toHaveProperty("desktop");
  expect(find("node:node-lost")).not.toHaveProperty("desktop");
  for (const environmentId of ["node:node-live", "node:node-lost"]) {
    expect(await invoke("environments.status", { environmentId }, context)).toEqual([
      true,
      find(environmentId),
      undefined,
    ]);
  }
});

const request = { profileId: "development", projectPath: "/projects/app" };

it("rejects invalid params before preparation", async () => {
  const service = workerService();
  const [ok, , error] = await call(
    "environments.prepare",
    { profileId: "development" },
    { service },
  );
  expect(ok).toBe(false);
  expect(error).toMatchObject({ code: ErrorCodes.INVALID_REQUEST });
  expect(service.prepare).not.toHaveBeenCalled();
});
