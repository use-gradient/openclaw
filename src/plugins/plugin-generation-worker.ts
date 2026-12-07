import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  bundledPluginCaptureInputs,
  resolveBundledPluginReloadSource,
} from "./plugin-bundled-reload.js";
import type { PluginGenerationArtifact } from "./plugin-generation-artifact.js";
import {
  capturePluginSourceSnapshot,
  createPluginGenerationArtifactSteps,
} from "./plugin-generation-capture.js";
import {
  inspectPluginGenerationSources,
  inspectPluginSourceDependencies,
} from "./plugin-generation-source-inspection.js";
import {
  nativeAdmissionStateFor,
  settlePluginNativeAdmissionState,
} from "./plugin-native-admission-state.js";
import { withPluginSourceAdmissionPublisher } from "./plugin-source-admission-context.js";
import { createPluginSourceAdmissionPublisher } from "./plugin-source-admission-store.js";
import {
  pluginSourceSnapshotClosureDigest,
  stagePluginSourceSnapshot,
} from "./plugin-source-snapshot-artifact.js";
import type {
  PluginSourceSnapshotBinding,
  PluginSourceSnapshotDescriptor,
} from "./plugin-source-snapshot.types.js";

export type PreparedPluginGenerationArtifact = {
  artifact: PluginGenerationArtifact;
  attachModuleSource(callback: (filename: string) => string): void;
};
type PreparationParameters = {
  rootDir: string;
  source: string | readonly string[];
  standalone?: boolean;
  bundledReload?: boolean;
};
export type PreparedPluginSourceSnapshot = {
  contentDigest: string;
  dependencyClosureDigest: string;
  publish(
    binding: PluginSourceSnapshotBinding,
  ): Promise<Omit<PluginSourceSnapshotDescriptor, "installedRevision">>;
  dispose(): void;
  disposeAsync(): Promise<void>;
};

/** Native admission writes go through the installed index when a selected root owns them. */
async function withAdmissionPublication<T>(
  rootDirs: readonly string[],
  run: () => T | Promise<T>,
): Promise<T> {
  const admission = nativeAdmissionStateFor();
  const publisher =
    rootDirs.some((rootDir) => admission.owners.has(path.resolve(rootDir))) &&
    !admission.artifactPreservingReadOnly
      ? createPluginSourceAdmissionPublisher({ stateDir: admission.publicationStateDir })
      : undefined;
  const result = await withPluginSourceAdmissionPublisher(publisher, run);
  await settlePluginNativeAdmissionState(admission);
  return result;
}

/** Capture source on this thread, yielding between steps so the event loop stays responsive. */
export async function preparePluginGenerationArtifact(
  params: PreparationParameters,
): Promise<PreparedPluginGenerationArtifact> {
  const bundledReloadSource = params.bundledReload
    ? resolveBundledPluginReloadSource(params.rootDir)
    : undefined;
  const [captureRoot, entries] = bundledPluginCaptureInputs({
    ...params,
    source: typeof params.source === "string" ? params.source : params.rootDir,
    bundledReloadSource,
  });
  const entryFile = params.standalone && !bundledReloadSource ? params.source : entries;
  let moduleSource: ((filename: string) => string) | undefined;
  const steps = createPluginGenerationArtifactSteps(
    captureRoot,
    entryFile,
    (run) => run(),
    (filename) => moduleSource?.(filename) ?? filename,
    undefined,
    undefined,
    bundledReloadSource,
  );
  const artifact = await withAdmissionPublication([captureRoot], async () => {
    let step = steps.next();
    while (!step.done) {
      await nextTurn();
      step = steps.next();
    }
    return step.value;
  });
  return {
    artifact,
    attachModuleSource: (mapper) => {
      moduleSource = mapper;
    },
  };
}

/** Capture unexecuted installation source; publication authority remains with the caller. */
export async function preparePluginSourceSnapshot(params: {
  rootDir: string;
  stateDir: string;
}): Promise<PreparedPluginSourceSnapshot> {
  const capture = capturePluginSourceSnapshot(params.rootDir);
  try {
    const { bindPluginSnapshotPublication } =
      await import("./plugin-source-snapshot-publication.js");
    return bindPluginSnapshotPublication(
      {
        contentDigest: capture.sourceDigest,
        dependencyClosureDigest: pluginSourceSnapshotClosureDigest(capture),
        // The installation owner checks authority before and after staging.
        stage: (binding) =>
          stagePluginSourceSnapshot({
            stateDir: params.stateDir,
            capture,
            binding,
            assertCurrent: () => {},
          }),
        dispose: () => capture.dispose(),
        disposeAsync: () => capture.disposeAsync(),
      },
      params.stateDir,
    );
  } catch (error) {
    await capture.disposeAsync();
    throw error;
  }
}

/** Inspect exact captured inputs without evaluating plugin code. */
export async function inspectPluginSourceDependenciesAsync(
  entries: Parameters<typeof inspectPluginSourceDependencies>[0],
  boundary?: Parameters<typeof inspectPluginSourceDependencies>[1],
): Promise<ReturnType<typeof inspectPluginSourceDependencies>> {
  return withAdmissionPublication(
    entries.map((entry) => entry.rootDir),
    () => inspectPluginSourceDependencies(entries, boundary),
  );
}

export async function inspectPluginGenerationSourcesAsync(
  entries: Parameters<typeof inspectPluginGenerationSources>[0],
): Promise<ReturnType<typeof inspectPluginGenerationSources>> {
  return withAdmissionPublication(
    entries.map((entry) => entry.rootDir),
    () => inspectPluginGenerationSources(entries),
  );
}
