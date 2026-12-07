import { channel } from "node:diagnostics_channel";
import fs from "node:fs";
import path from "node:path";
import { threadId } from "node:worker_threads";
import { afterEach, beforeEach, expect, vi } from "vitest";
import type { FixtureReceiptChannel } from "../../../test/helpers/fixture-receipts.js";
import { withinTest } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.types.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../../state/openclaw-agent-db.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../auth-profiles/runtime-snapshots.js";
import { closeAuthProfileReadPool } from "../auth-profiles/sqlite-read-pool.js";
import type { ModelCatalogSnapshot } from "../model-catalog.types.js";
import {
  encodePluginModelCatalogRelativePath,
  PLUGIN_MODEL_CATALOG_GENERATED_BY,
  replacePersistedPluginModelCatalogs,
} from "../plugin-model-catalog.js";
import * as catalogWorker from "../prepared-model-catalog-worker.js";
import { isPreparedModelCatalogFull } from "../prepared-model-runtime.full-catalog.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "../prepared-model-runtime.test-support.js";
import type { PreparedModelRuntimeSnapshot } from "../prepared-model-runtime.types.js";

export function writeCodexAuth(codexHome: string, marker: string): void {
  const authPath = path.join(codexHome, "auth.json");
  const payload = Buffer.from(
    JSON.stringify({
      exp: Math.floor(Date.now() / 1000) + 3600,
      ...(marker ? { marker } : {}),
    }),
  ).toString("base64url");
  fs.writeFileSync(
    authPath,
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: {
        access_token: `header.${payload}.signature`,
        refresh_token: `refresh-${marker}-not-real`,
      },
    }),
    "utf8",
  );
  const future = new Date(Date.now() + 2_000);
  fs.utimesSync(authPath, future, future);
}

const waitTimeoutMs = 30_000;
const catalogStartCount = (marker: string) =>
  fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").split("start\n").length - 1 : 0;

export function usePreparedCatalogWorkerFixtures(
  fixtureOptions: { observeCatalogWork?: boolean } = {},
) {
  const retirements = new Set<() => void | Promise<void>>();
  const catalogSettlements = new Map<string, (operation: PromiseLike<unknown>) => void>();
  let restoreCatalogFactory: (() => void) | undefined;
  beforeEach(() => {
    if (fixtureOptions.observeCatalogWork) {
      const createCatalog = catalogWorker.createPreparedModelCatalogWorker;
      const catalogTracking = vi
        .spyOn(catalogWorker, "createPreparedModelCatalogWorker")
        .mockImplementation((params) => {
          const catalog = createCatalog(params);
          return {
            ...catalog,
            loadCatalog: (...args) => {
              const operation = catalog.loadCatalog(...args);
              // Bounded foreground reads may return retained rows before acquisition even starts.
              catalogSettlements.get(params.agentFacts.input.agentDir)?.(operation);
              catalogSettlements.delete(params.agentFacts.input.agentDir);
              return operation;
            },
          };
        });
      restoreCatalogFactory = () => catalogTracking.mockRestore();
    }
  });
  const tempDirs = useAutoCleanupTempDirTracker((cleanup) => {
    afterEach(async () => {
      // Direct snapshots bypass registered owners. Fence them before late continuations can use
      // a removed fixture or enter the next test's catalog queue.
      try {
        for (const retire of retirements) {
          await retire();
        }
        retirements.clear();
        await resetPreparedModelRuntimeSnapshotsForTest();
      } finally {
        restoreCatalogFactory?.();
        restoreCatalogFactory = undefined;
        catalogSettlements.clear();
        clearRuntimeAuthProfileStoreSnapshots();
        closeAuthProfileReadPool();
        await closeOpenClawAgentDatabasesAsync();
        closeOpenClawAgentDatabasesForTest();
        // Agent lease retirement can retain shared actors; retire them before roots can reuse inodes.
        await closeStateDatabaseForTest();
        cleanup();
      }
    });
  });
  return {
    makeTempDir: (prefix: string) => tempDirs.make(prefix),
    observeCatalogEntry: (
      receipts: FixtureReceiptChannel,
      fixture: { marker: string; agentDir: string },
    ) => {
      const { marker, agentDir } = fixture;
      const count = catalogStartCount(marker) + 1;
      const completed = createDeferredCore<unknown>();
      catalogSettlements.set(agentDir, completed.resolve);
      return (operation: PromiseLike<unknown>, signal: AbortSignal) =>
        withinTest(
          catalogFixtureEventBeforeSettlement(
            receipts,
            marker,
            Promise.all([operation, completed.promise]),
            count,
          ),
          signal,
        );
    },
    retireAfterTest: (retire: () => void | Promise<void>) => {
      retirements.add(retire);
    },
  };
}

/** Confirms the durable start record if the catalog reply beats its independent receipt. */
async function catalogFixtureEventBeforeSettlement(
  receipts: FixtureReceiptChannel,
  marker: string,
  operation: PromiseLike<unknown>,
  count = 1,
): Promise<void> {
  const recorded = () => catalogStartCount(marker) >= count;
  const settled = Promise.resolve(operation).then(
    () => {
      expect(recorded(), `Catalog task settled before start reached ${marker}`).toBe(true);
    },
    (error: unknown) => {
      if (!recorded()) {
        throw error;
      }
    },
  );
  await Promise.race([receipts.waitFor(marker, "start", count), settled]);
}

export function observeSyntheticAuth(root: string) {
  const pending = { entered: createDeferredCore(), aborted: createDeferredCore() };
  const events = channel(`openclaw.fixture.synthetic-auth:${root}`);
  const observe = (event: unknown) => {
    if (event === "entered" || event === "aborted") {
      pending[event].resolve();
    }
  };
  events.subscribe(observe);
  return {
    entered: pending.entered.promise,
    aborted: pending.aborted.promise,
    close: () => events.unsubscribe(observe),
  };
}

export function writeSyntheticAuthDiscoveryFixture(params: {
  root: string;
  pluginDir: string;
  harnessId: string;
  unrelatedId: string;
  pluginVersion: string;
  asyncSyntheticAuth?: boolean;
  syntheticAuthAvailable?: boolean;
}): void {
  const probePath = path.join(params.root, "synthetic-auth-probes.txt");
  fs.writeFileSync(
    path.join(params.pluginDir, "provider-discovery.cjs"),
    `const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(path.join(params.root, "discovery-artifact-paths.jsonl"))}, JSON.stringify({ threadId: require("node:worker_threads").threadId, filename: __filename }) + "\\n");
fs.appendFileSync(${JSON.stringify(path.join(params.root, "discovery-artifacts.txt"))}, ${JSON.stringify(params.pluginVersion)} + "\\n");
module.exports = {
  id: ${JSON.stringify(params.harnessId)},
  hookAliases: [${JSON.stringify(params.unrelatedId)}],
  label: "Worker catalog fixture synthetic auth",
  auth: [],
  ${params.asyncSyntheticAuth ? "async prepareSyntheticAuth" : "resolveSyntheticAuth"}({ provider, signal }) {
    ${
      params.asyncSyntheticAuth
        ? `
    if (require("node:worker_threads").threadId !== ${threadId}) throw Error("native auth probe entered worker");
    fs.appendFileSync(${JSON.stringify(path.join(params.root, "synthetic-auth-owner.txt"))}, "parent\\n");
    require("node:diagnostics_channel").channel(${JSON.stringify(`openclaw.fixture.synthetic-auth:${params.root}`)}).publish("entered");
    if (fs.existsSync(${JSON.stringify(path.join(params.root, "synthetic-auth-hold"))})) {
      if (!signal) throw Error("held auth probe has no cancellation owner");
      await new Promise((resolve, reject) => {
        const abort = () => {
          fs.appendFileSync(${JSON.stringify(path.join(params.root, "synthetic-auth-cancel.txt"))}, "abort\\n");
          require("node:diagnostics_channel").channel(${JSON.stringify(`openclaw.fixture.synthetic-auth:${params.root}`)}).publish("aborted");
          const cleanup = setInterval(() => {
            if (fs.existsSync(${JSON.stringify(path.join(params.root, "synthetic-auth-hold"))})) return;
            clearInterval(cleanup);
            fs.appendFileSync(${JSON.stringify(path.join(params.root, "synthetic-auth-cancel.txt"))}, "joined\\n");
            reject(signal.reason);
          }, 5);
        };
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      });
    }
    `
        : ""
    }
    fs.appendFileSync(${JSON.stringify(probePath)}, provider + "\\n");
    return ${params.syntheticAuthAvailable !== false} && provider === ${JSON.stringify(params.harnessId)}
      ? { apiKey: "native-login-not-real", source: "fixture native login", mode: "oauth" }
      : undefined;
  },
};
`,
    "utf8",
  );
}

export function markPluginMetadataSnapshotProvided(
  snapshot: PluginMetadataSnapshot,
): PluginMetadataSnapshot {
  return { ...snapshot, registrySource: "provided", registryDiagnostics: [] };
}

export function readCatalogDiscoveryCaptures(root: string) {
  return fs
    .readFileSync(path.join(root, "discovery-artifact-paths.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { threadId: number; filename: string });
}

/** Full-result assertions follow publication after the bounded foreground read returns. */
export async function loadCompletedFullCatalog(
  snapshot: PreparedModelRuntimeSnapshot,
  options?: { refresh?: boolean },
): Promise<ModelCatalogSnapshot> {
  const previous = snapshot.readFullModelCatalog!();
  await snapshot.loadFullModelCatalog!(options);
  let completed: ModelCatalogSnapshot | undefined;
  await expect
    .poll(
      () => {
        completed = snapshot.readFullModelCatalog!();
        return Boolean(
          completed &&
          isPreparedModelCatalogFull(completed) &&
          !completed.pendingProviders?.length &&
          !completed.refreshFailed &&
          (!options?.refresh || completed !== previous),
        );
      },
      { timeout: waitTimeoutMs },
    )
    .toBe(true);
  return completed!;
}

export async function seedFixturePluginModelCatalog(
  agentDir: string,
  env: NodeJS.ProcessEnv,
  pluginId: string,
  providerId: string,
): Promise<void> {
  await replacePersistedPluginModelCatalogs({
    agentDir,
    env,
    pluginCatalogWrites: {
      [encodePluginModelCatalogRelativePath(pluginId)]: JSON.stringify({
        generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
        providers: {
          [providerId]: {
            baseUrl: "https://worker-catalog.invalid/v1",
            api: "openai-completions",
            apiKey: "WORKER_CATALOG_API_KEY",
            models: [{ id: "sqlite-model", name: "SQLite model" }],
          },
        },
      }),
    },
  });
}

export function writeCatalogFailureControl(
  root: string,
  providerId: string,
  aliasId: string,
): string {
  const catalogControlPath = path.join(root, "catalog-control.txt");
  fs.writeFileSync(catalogControlPath, "legacy", "utf8");
  return `const catalogControl = fs.readFileSync(${JSON.stringify(catalogControlPath)}, "utf8");
          const legacyModels = [{ id: "Learned", name: "Uppercase legacy model" }, { id: "learned", name: "Lowercase legacy model" }];
          if (catalogControl === "unavailable" || catalogControl === "seed") return {
            providers: catalogControl === "seed" ? { [${JSON.stringify(providerId)}]: {
              baseUrl: "https://worker-catalog.invalid/v1", api: "openai-completions",
              models: [{ id: "Learned", name: "Fallback seed" }],
            } } : {},
            outcomes: [{ provider: ${JSON.stringify(providerId)}, status: "unavailable" }],
          };
          if (catalogControl === "auth-rejected") return {
            providers: {},
            outcomes: [{ provider: ${JSON.stringify(providerId)}, status: "auth-rejected" }],
          };
          if (catalogControl === "configured") return undefined;
          if (catalogControl === "empty") return { provider: { baseUrl: "https://worker-catalog.invalid/v1", api: "openai-completions", models: [] } };
          if (catalogControl === "alias") return { providers: { [${JSON.stringify(aliasId)}]: {
            baseUrl: "https://worker-catalog.invalid/v1", api: "openai-completions", models: legacyModels,
          } } };`;
}
