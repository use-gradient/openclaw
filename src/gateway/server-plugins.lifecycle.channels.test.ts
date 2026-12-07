/** Real Gateway channel ownership across plugin replacement and failed cleanup. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { waitForGatewayStartup } from "../../test/helpers/gateway-startup.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  attachRuntimeConfigWriteApplication,
  createRuntimeConfigWriteApplication,
  type RuntimeConfigWriteApplicationStatus,
} from "../config/runtime-write-application.js";
import * as configFileSource from "../config/source-file.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { commitConfigWithPendingPluginInstalls } from "../plugins/install-record-commit.js";
import { createWatcherMock } from "./config-reload.watcher.test-support.js";
import {
  installInstanceBindingConfigIo,
  closePluginGateway,
  configurePluginGateway,
  startPluginGateway,
  reloadPlugin,
  writeJson,
  type PluginServer,
  type PluginSocket,
} from "./server-plugins.lifecycle.test-support.js";
import { loadGatewayTestConfig } from "./test-helpers.config-runtime.js";
import { connectWebchatClient, installGatewayTestHooks, rpcReq } from "./test-helpers.server.js";

// Fixtures must register real plugins after the shared helpers install their mocks.
vi.doUnmock("../plugins/loader.js");
installGatewayTestHooks({ scope: "suite" });
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
installInstanceBindingConfigIo();

async function useGatewayGraphPluginRuntime(): Promise<void> {
  // Keep the real lazy runtime on this server fixture's mocked Vitest graph.
  const runtimeModule = await import("../plugins/runtime/index.js");
  const nativeModule = await import("../plugins/native-module-require.js");
  const nativeLoad = nativeModule.tryNativeRequireModule;
  const runtimePaths = new Set([
    path.resolve("src/plugins/runtime/index.ts"),
    path.resolve("dist/plugins/runtime/index.js"),
  ]);
  const runtimeLoader = vi
    .spyOn(nativeModule, "tryNativeRequireModule")
    .mockImplementation((modulePath, options) =>
      runtimePaths.has(modulePath)
        ? { ok: true, moduleExport: runtimeModule }
        : nativeLoad(modulePath, options),
    );
  onTestFinished(() => runtimeLoader.mockRestore());
}

function enabledPlugins(ids: string[], previous: OpenClawConfig["plugins"] = {}) {
  return {
    ...previous,
    enabled: true,
    allow: ids,
    entries: {
      ...previous.entries,
      ...Object.fromEntries(ids.map((id) => [id, { enabled: true }])),
    },
  };
}

let server: PluginServer | undefined;
let socket: PluginSocket | undefined;

afterEach(async () => {
  try {
    await closePluginGateway(server, socket);
  } finally {
    server = undefined;
    socket = undefined;
  }
});

it(
  "hot-applies pending installs without restarting a sibling whose package metadata keys were reordered",
  { timeout: 120_000 },
  async () => {
    const bundledRoot = tempDirs.make("openclaw-cold-channel-");
    for (const channel of ["cold-chat", "sibling-chat"]) {
      const id = `${channel}-owner`;
      const pluginDir = path.join(bundledRoot, id);
      await fs.mkdir(pluginDir, { recursive: true });
      await writeJson(path.join(pluginDir, "package.json"), {
        name: id,
        type: "commonjs",
        main: "index.js",
        openclaw: { extensions: ["./index.js"], runtimeExtensions: ["./index.js"] },
        peerDependencies: { openclaw: ">=2026.1.1" },
      });
      await writeJson(path.join(pluginDir, "openclaw.plugin.json"), {
        id,
        channels: [channel],
        activation: { onStartup: true },
        channelConfigs: {
          [channel]: {
            schema: {
              type: "object",
              additionalProperties: false,
              properties: { enabled: { type: "boolean" }, label: { type: "string" } },
            },
          },
        },
        configSchema: { type: "object", additionalProperties: false, properties: {} },
      });
      await fs.writeFile(
        path.join(pluginDir, "index.js"),
        `
module.exports = { id: ${JSON.stringify(id)}, register(api) {
  const instance = require("node:crypto").randomUUID();
  const channel = ${JSON.stringify(channel)};
  const captured = api.config.channels?.[channel] ?? null;
  let starts = 0, stops = 0;
  api.registerGatewayMethod(channel + ".probe", ({ context, respond }) => {
    respond(true, { instance, captured, starts, stops, pid: process.pid, reloadSettled: context.isConfigReloadSettled() });
  }, { scope: "operator.read" });
  if (!captured?.enabled) return;
  api.registerChannel({ id: channel,
    meta: { id: channel, label: channel, selectionLabel: channel, docsPath: "/channels", blurb: "Synthetic setup channel" },
    capabilities: { chatTypes: ["direct"] },
    config: { listAccountIds: () => ["default"], resolveAccount: () => ({ accountId: "default", enabled: true }), isConfigured: () => true },
    gateway: { async startAccount({ abortSignal, setStatus }) {
      starts++;
      setStatus({ accountId: "default", running: true, connected: true, lifecycle: "ready" });
      await new Promise((resolve) => {
        if (abortSignal.aborted) { resolve(); return; }
        abortSignal.addEventListener("abort", resolve, { once: true });
      });
      stops++;
    } },
  });
} };`,
      );
    }
    const configPath = configurePluginGateway(bundledRoot, true);
    const config = loadGatewayTestConfig();
    config.plugins = enabledPlugins(["cold-chat-owner", "sibling-chat-owner"], {
      slots: { memory: "none" },
    });
    config.channels = { "sibling-chat": { enabled: true, label: "retained" } };
    await writeJson(configPath, config);
    const hotReloadRecovery = vi.fn(() => ({ status: "emitted" as const }));
    await useGatewayGraphPluginRuntime();
    const createConfigFileAdapter = configFileSource.createConfigFileAdapter;
    let configWatcher: ReturnType<typeof createWatcherMock> | undefined;
    const watchSpy = vi
      .spyOn(configFileSource, "createConfigFileAdapter")
      .mockImplementation((options) => {
        if (options.path !== configPath) {
          return createConfigFileAdapter(options);
        }
        // Explicit writes own reloads; inject the filesystem echo at its race boundary below.
        const watcher = createWatcherMock();
        configWatcher = watcher;
        const adapter = watcher.attach(options);
        return {
          ...adapter,
          async start() {
            await adapter.start();
            queueMicrotask(() => watcher.emit("ready"));
          },
        };
      });
    onTestFinished(() => watchSpy.mockRestore());
    const started = await startPluginGateway({ hotReloadRecovery });
    server = started.server;
    await server.startupSettled;
    await waitForGatewayStartup(started.port);
    socket = await connectWebchatClient({ port: started.port, scopes: ["operator.admin"] });
    const connected = socket;
    type Probe = {
      instance: string;
      captured: { enabled: boolean; label: string } | null;
      starts: number;
      stops: number;
      pid: number;
      reloadSettled: boolean;
    };
    // Registration precedes watcher settlement; poll only the read, never the mutation.
    const settledProbe = (channel: string) =>
      vi.waitFor(
        async () => {
          const result = await rpcReq<Probe>(connected, `${channel}.probe`, {});
          expect(result.ok, result.error?.message).toBe(true);
          assert.ok(result.payload);
          const { reloadSettled, ...binding } = result.payload;
          expect(reloadSettled).toBe(true);
          return binding;
        },
        { timeout: 10_000 },
      );
    await expect.poll(async () => (await settledProbe("sibling-chat")).starts).toBe(1);
    const sibling = await settledProbe("sibling-chat");
    const cold = await settledProbe("cold-chat");
    expect(cold).toMatchObject({ captured: null, starts: 0, stops: 0, pid: process.pid });
    for (const label of ["first setup", "edited setup"]) {
      const current = await rpcReq<{ hash: string }>(connected, "config.get", {});
      const changed = await rpcReq(connected, "config.patch", {
        raw: JSON.stringify({ channels: { "cold-chat": { enabled: true, label } } }),
        baseHash: current.payload?.hash,
      });
      if (changed.ok) {
        expect(changed.payload).toMatchObject({
          sentinel: { payload: { stats: { requiresRestart: false } } },
        });
      } else {
        // Reload settlement does not join predecessor cleanup or concurrent plugin calls.
        expect(changed.error).toMatchObject({
          code: "UNAVAILABLE",
          details: {
            application: { status: "deferred" },
            persistedConfig: { config: { channels: { "cold-chat": { enabled: true, label } } } },
          },
        });
      }
      await expect
        .poll(async () => (await settledProbe("cold-chat")).captured?.label, { timeout: 10_000 })
        .toBe(label);
      const replacement = await settledProbe("cold-chat");
      expect(replacement).toMatchObject({ starts: 1, stops: 0, pid: cold.pid });
      expect(replacement.instance).not.toBe(cold.instance);
      expect(await settledProbe("sibling-chat")).toEqual(sibling);
    }
    // Installing another plugin can rebuild metadata through a different producer.
    // Reordering an unchanged sibling's package keys must not stop its live account.
    const siblingPackagePath = path.join(bundledRoot, "sibling-chat-owner", "package.json");
    const siblingPackage = JSON.parse(await fs.readFile(siblingPackagePath, "utf8"));
    siblingPackage.openclaw = { runtimeExtensions: ["./index.js"], extensions: ["./index.js"] };
    await writeJson(siblingPackagePath, siblingPackage);
    const persisted = JSON.parse(await fs.readFile(configPath, "utf8"));
    persisted.channels["cold-chat"] = { enabled: true, label: "installed setup" };
    const installPath = path.join(bundledRoot, "cold-chat-owner");
    persisted.plugins.installs = {
      "cold-chat-owner": { source: "path", sourcePath: installPath, installPath },
    };
    const application = createRuntimeConfigWriteApplication();
    const committed = await commitConfigWithPendingPluginInstalls({
      writeOptions: attachRuntimeConfigWriteApplication({}, application),
      nextConfig: persisted,
    });
    expect(committed.afterWrite.mode).toBe("auto");
    expect(application.claimed).toBe(true);
    // The receipt can defer while retained work retires; observe actual application below.
    const applicationResult = await application.result;
    if (applicationResult !== "applied") {
      expect(applicationResult).toEqual({
        status: "deferred",
        reason: expect.any(String),
        appliesWhen: expect.any(String),
      } satisfies RuntimeConfigWriteApplicationStatus);
    }
    await expect
      .poll(async () => (await settledProbe("cold-chat")).captured?.label, { timeout: 10_000 })
      .toBe("installed setup");
    expect(await settledProbe("cold-chat")).toMatchObject({ starts: 1, stops: 0, pid: cold.pid });
    expect(await settledProbe("sibling-chat")).toEqual(sibling);
    assert.ok(configWatcher);
    const watcher = configWatcher;
    const metadataModule = await import("../config/io.plugin-metadata.js");
    const resolveMetadata = metadataModule.resolveConfigWidePluginMetadataSnapshotAsync;
    let echoed = false;
    const metadataSpy = vi
      .spyOn(metadataModule, "resolveConfigWidePluginMetadataSnapshotAsync")
      .mockImplementation(async (params) => {
        const metadata = await resolveMetadata(params);
        if (!echoed && params.allowCurrent === false) {
          echoed = true;
          // The config write can echo while explicit reload prepares its metadata.
          watcher.emit("change", configPath);
        }
        return metadata;
      });
    onTestFinished(() => metadataSpy.mockRestore());
    const explicit = await reloadPlugin(connected, "cold-chat-owner");
    expect(echoed).toBe(true);
    expect(explicit.ok, explicit.error?.message).toBe(true);
    expect(await settledProbe("sibling-chat")).toEqual(sibling);
    expect(connected.readyState).toBe(connected.OPEN);
    expect(hotReloadRecovery).not.toHaveBeenCalled();
  },
);
