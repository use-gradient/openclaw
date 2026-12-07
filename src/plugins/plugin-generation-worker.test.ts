import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { closeDefaultRetainedNativeWorkerSource } from "../infra/worker-native-lifecycle.js";
import { withArtifactPreservingStateReads } from "../state/openclaw-state-db-readonly.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { expectCollected } from "../test-utils/retention.js";
import { resolvePluginInstallRoots, withPluginInstallRoots } from "./install-root-context.js";
import { writePersistedInstalledPluginIndex } from "./installed-plugin-index-store-write.js";
import { readPersistedInstalledPluginIndex } from "./installed-plugin-index-store.js";
import { createPluginCache, retirePluginCache, withPluginCache } from "./plugin-cache.js";
import { createFixture } from "./plugin-generation-artifact.admission.test-support.js";
import { expectBytes } from "./plugin-generation-capture.test-support.js";
import { preparePluginGenerationArtifact } from "./plugin-generation-worker.js";
import { isPluginSourceAcquisitionError } from "./plugin-instance-error.js";
import {
  nativeAdmissionStateFor,
  preparePluginNativeAdmissions,
  settlePluginNativeAdmissions,
} from "./plugin-native-admission-state.js";
import { withPluginSourceAdmissionPublisher } from "./plugin-source-admission-context.js";
import type { PluginSourceAdmissionReceipt } from "./plugin-source-admission.types.js";
import { withPluginSourceCaptureStorage } from "./plugin-source-capture-context.js";
import { writeArtifacts as writeTree } from "./public-surface.test-support.js";

const temp = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

type Fixture = ReturnType<typeof createFixture>;
const prepare = (fixture: Fixture) =>
  preparePluginGenerationArtifact({ rootDir: fixture.root, source: fixture.entry });
async function withPrepared<T>(
  preparing: ReturnType<typeof prepare>,
  run: (artifact: Awaited<ReturnType<typeof prepare>>["artifact"]) => T,
) {
  const { artifact } = await preparing;
  try {
    return await run(artifact);
  } finally {
    await artifact.disposeAsync();
  }
}
const expectSource = (
  source: { resolve(filename: string): string },
  filename: string,
  text = "fixture",
) => expect(fs.readFileSync(source.resolve(filename), "utf8")).toContain(text);
const withStorage = <T>(stateDir: string, run: () => T) =>
  withPluginSourceCaptureStorage({ stateDir, placement: "temporary" }, run);

function sourceFixture(version?: string) {
  const root = fs.realpathSync(temp.make("plugin-generation-worker-"));
  const source = path.join(root, "source");
  const entry = path.join(source, "index.js");
  writeTree(source, {
    "package.json": { name: "fixture", version, type: "module" },
    "index.js": "export const value = 42;",
  });
  return { root, source, entry };
}

it("keeps source acquisition classification and errno", async () => {
  const root = temp.make("plugin-preparation-unavailable-");
  const missing = path.join(root, "missing");
  await withStorage(root, async () => {
    let failure: unknown;
    try {
      await preparePluginGenerationArtifact({
        rootDir: missing,
        source: path.join(missing, "index.cjs"),
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ name: "Error", code: "ENOENT" });
    expect(isPluginSourceAcquisitionError(failure)).toBe(true);
  });
});

it.each(["missing", "directory"] as const)(
  "classifies an owned %s entry preparation call after initial capture",
  async (kind) => {
    const { root, source, entry } = sourceFixture();
    writeTree(source, { "directory.cjs/index.cjs": "module.exports = {};" });
    await withStorage(root, async () => {
      const prepared = await preparePluginGenerationArtifact({ rootDir: source, source: entry });
      let failure: unknown;
      try {
        const target = path.join(source, `${kind}.cjs`);
        prepared.artifact.prepareModule(prepared.artifact.resolve(target));
      } catch (error) {
        failure = error;
      } finally {
        await prepared.artifact.disposeAsync();
      }
      expect(failure).toBeInstanceOf(Error);
      expect(isPluginSourceAcquisitionError(failure)).toBe(true);
    });
  },
);

it("maps first-demand source locally after asynchronous preparation", async () => {
  const { root, source, entry } = sourceFixture();
  writeTree(source, { "dependency.js": "export const value = 7;" });
  await withArtifactPreservingStateReads(() =>
    withStorage(root, async () => {
      const prepared = await preparePluginGenerationArtifact({ rootDir: source, source: entry });
      const mappings: string[] = [];
      prepared.attachModuleSource((filename) => {
        mappings.push(filename);
        return filename;
      });
      try {
        const capturedEntry = prepared.artifact.resolve(entry);
        prepared.artifact.prepareModule(capturedEntry);
        const captured = prepared.artifact.captureModule(capturedEntry, "./dependency.js", [
          "node",
          "import",
        ]);
        expect(mappings.length).toBeGreaterThan(0);
        expect(captured && "target" in captured && fs.readFileSync(captured.target, "utf8")).toBe(
          "export const value = 7;",
        );
      } finally {
        await prepared.artifact.disposeAsync();
      }
    }),
  );
});

async function withFixture(
  label: string,
  run: (context: {
    state: OpenClawTestState;
    fixture: Fixture;
    cache: ReturnType<typeof createPluginCache>;
  }) => Promise<void>,
  readOnly = true,
) {
  await withOpenClawTestState({ label }, async (state) => {
    const fixture = createFixture(state.path("installed"), false);
    const cache = createPluginCache();
    const work = () =>
      withPluginCache(cache, () =>
        withStorage(state.stateDir, () => run({ state, fixture, cache })),
      );
    try {
      await (readOnly ? withArtifactPreservingStateReads(work) : work());
    } finally {
      await retirePluginCache(cache);
    }
  });
}

it.each(["content", "source-path"] as const)(
  "keeps one native namespace while receipts replace %s",
  async (change) => {
    await withFixture("namespace-retention", async ({ fixture }) => {
      let filename = fixture.filename;
      for (const edit of [1, 2, 3]) {
        if (change === "source-path") {
          const next = path.join(fixture.root, `native-${edit}.so`);
          fs.renameSync(filename, next);
          filename = next;
        }
        fs.writeFileSync(filename, Buffer.alloc(fixture.bytes.length, String(edit)));
        await withPrepared(prepare(fixture), () => undefined);
        expect(nativeAdmissionStateFor().namespaces.size).toBe(1);
        expect([...nativeAdmissionStateFor().files.keys()]).toEqual([filename]);
      }
    });
  },
);

it.each(["deferred", "superseded", "terminal"] as const)(
  "defers %s lazy-capture publication to admission settlement",
  async (mode) => {
    await withFixture(
      "lazy-admission",
      async ({ state, fixture, cache }) => {
        const neighbor = createFixture(state.path("dependency"), false);
        const accepted: PluginSourceAdmissionReceipt[] = [];
        let writable = false;
        await withPluginSourceAdmissionPublisher(
          async (publication) => {
            if (writable) {
              accepted.push(publication.receipt);
            }
            return writable;
          },
          async () => {
            preparePluginNativeAdmissions(fixture.index, cache);
            preparePluginNativeAdmissions(neighbor.index, cache);
            const prepared = await prepare(fixture);
            writable = mode === "superseded";
            let captured: string;
            try {
              // Synchronous lookup queues the latest receipt without waiting on its
              // write. Terminal disposal must not strand the retry.
              captured = fs.realpathSync(
                prepared.artifact.captureResolvedModule(neighbor.filename)!,
              );
              expectBytes(captured, neighbor.bytes);
            } finally {
              if (mode === "terminal") {
                await closeDefaultRetainedNativeWorkerSource();
              }
              await prepared.artifact.disposeAsync();
            }
            if (mode !== "superseded") {
              expect(accepted).toEqual([]);
            }
            writable = true;
            await settlePluginNativeAdmissions(cache);
            expect(accepted.at(-1)?.nativeArtifacts[neighbor.filename]).toBeDefined();
            expect(accepted.every((receipt) => receipt.nativeArtifacts[neighbor.filename])).toBe(
              true,
            );
            await retirePluginCache(cache);
            expectBytes(captured!, neighbor.bytes);
          },
        );
      },
      false,
    );
  },
);

it("publishes native admission to pinned install roots while capture storage is redirected", async () => {
  await withOpenClawTestState({ label: "worker-pinned-admission" }, async (state) => {
    const fixture = createFixture(state.path("installed"), false);
    const roots = { ...resolvePluginInstallRoots(state.env), stateDir: state.path("operator") };
    const cache = createPluginCache();
    await writePersistedInstalledPluginIndex(fixture.index, { stateDir: roots.stateDir });
    await writePersistedInstalledPluginIndex(fixture.index, { stateDir: state.stateDir });
    try {
      await withPluginCache(cache, () =>
        withPluginInstallRoots(roots, () =>
          withStorage(state.stateDir, async () => {
            preparePluginNativeAdmissions(fixture.index, cache);
            await withPrepared(prepare(fixture), async (artifact) => {
              expect(fs.existsSync(state.statePath("tmp", "plugin-captures"))).toBe(false);
              const captured = fs.realpathSync(artifact.resolve(fixture.filename));
              expectBytes(captured, fixture.bytes);
              const persisted = await readPersistedInstalledPluginIndex({
                stateDir: roots.stateDir,
              });
              const receipt = Object.values(persisted?.plugins[0]?.sourceAdmissions ?? {})[0];
              expect(receipt?.nativeArtifacts[fixture.filename]?.capturedPath).toBe(captured);
              const redirected = await readPersistedInstalledPluginIndex({
                stateDir: state.stateDir,
              });
              expect(Object.keys(redirected?.plugins[0]?.sourceAdmissions ?? {})).toHaveLength(0);
            });
          }),
        ),
      );
    } finally {
      await retirePluginCache(cache);
      await closeOpenClawStateDatabaseByPathAsync(
        resolveOpenClawStateSqlitePath({ ...state.env, OPENCLAW_STATE_DIR: roots.stateDir }),
      );
    }
  });
});

it.each(["capture", "captureAsync", "custody", "fork"] as const)(
  "keeps host-local %s recovery alive after owner disposal",
  async (operation) => {
    const { root, source, entry } = sourceFixture("1.0.0");
    await withArtifactPreservingStateReads(() =>
      withStorage(root, async () => {
        const prepared = await preparePluginGenerationArtifact({ rootDir: source, source: entry });
        prepared.attachModuleSource((filename) => filename);
        const artifact = prepared.artifact;
        let moduleFactCallbacks: WeakRef<object>[] | undefined;
        expectSource(artifact, entry, "42");
        if (operation === "capture") {
          moduleFactCallbacks = (() => {
            const capturedEntry = artifact.resolve(entry);
            artifact.prepareModule(capturedEntry);
            const facts = artifact.moduleFacts(capturedEntry)!;
            expect(facts.isRequireReference("./missing.js")).toBe(false);
            return [
              new WeakRef(facts.isRequireReference),
              new WeakRef(facts.prepareDependency),
              new WeakRef(facts.capture),
            ];
          })();
        }
        // Recovery copies carry no deadline. Advance the clock past any old
        // budget without sleeping.
        const parentRecovery = operation === "fork" ? artifact.captureRecoverySource() : undefined;
        const now = performance.now();
        const clock = vi
          .spyOn(performance, "now")
          .mockReturnValue(now + (operation === "captureAsync" ? 120_001 : 30_001));
        clock.mockReturnValueOnce(now);
        let recovery: ReturnType<typeof artifact.captureRecoverySource>;
        try {
          recovery = parentRecovery
            ? parentRecovery.fork()
            : operation === "custody"
              ? artifact.retainSourceCustody().source
              : operation === "captureAsync"
                ? await artifact.captureRecoverySourceAsync!()
                : artifact.captureRecoverySource();
        } finally {
          clock.mockRestore();
          await parentRecovery?.disposeAsync();
        }
        expectSource(artifact, entry, "42");
        await artifact.disposeAsync();
        await expectCollected(...(moduleFactCallbacks ?? []));
        expectSource(recovery, entry, "42");
        const recoveredEntry = recovery.resolve(entry);
        await recovery.disposeAsync();
        // Later rollback generations compose this path mapping after its producer retires.
        expect(recovery.resolve(entry)).toBe(recoveredEntry);
        expect(() => recovery.resolve(path.join(root, "outside.js"))).toThrow(
          "Plugin recovery entry is outside its captured source package",
        );
      }),
    );
  },
);
