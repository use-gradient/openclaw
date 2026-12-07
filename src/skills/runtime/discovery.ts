import path from "node:path";
import { readDirectoryIdentity } from "@openclaw/fs-safe/advanced";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { isPathInside } from "../../infra/path-guards.js";
import {
  createPluginCache,
  withPluginCache,
  type PluginCache,
} from "../../plugins/plugin-cache.js";
import { getCurrentPluginMetadataSnapshotRuntime } from "../../plugins/plugin-metadata-snapshot.runtime.js";
import {
  capturePluginAgentSkillsDirs,
  capturePluginSkillContributions,
  resolvePluginSkillRoots,
  resolvePluginSkillRootsFromContributions,
  type PluginSkillContribution,
} from "../loading/plugin-skills.js";
import type { Skill } from "../loading/skill-contract.js";
import {
  appendLowerPrecedenceSkillRecords,
  mergeSkillRecords,
} from "../loading/skill-precedence.js";
import type { SkillSourceReadBatch } from "../loading/skill-root-loader.js";
import { tryRealpath } from "../loading/symlink-targets.js";
import { resolveWorkspaceSkillDirectories } from "../loading/workspace-skill-roots.js";
import { readWorkspaceSkillSources } from "../loading/workspace-skill-source-reader.js";
import {
  resolveWorkspaceSkillSourcePlan,
  splitSkillSourcePlan,
  type WorkspaceSkillSourcePlanOptions,
} from "../loading/workspace-skill-sources.js";
import type {
  WorkspaceSkillSourcePlan,
  WorkspaceSkillSourceRequest,
  WorkspaceSkillSources,
} from "../loading/workspace-skill-sources.types.js";
import { resolveSkillFileHost } from "../skill-file-host.js";

/** Environment that selects skill roots; part of every plan and source key. */
export function captureSkillsDiscoveryEnvironment() {
  return {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    OPENCLAW_HOME: process.env.OPENCLAW_HOME,
    OPENCLAW_PROFILE: process.env.OPENCLAW_PROFILE,
    OPENCLAW_STATE_DIR: process.env.OPENCLAW_STATE_DIR,
    OPENCLAW_CONFIG_PATH: process.env.OPENCLAW_CONFIG_PATH,
    OPENCLAW_BUNDLED_SKILLS_DIR: process.env.OPENCLAW_BUNDLED_SKILLS_DIR,
    OPENCLAW_BUNDLED_PLUGINS_DIR: process.env.OPENCLAW_BUNDLED_PLUGINS_DIR,
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: process.env.OPENCLAW_DISABLE_BUNDLED_PLUGINS,
    PREFIX: process.env.PREFIX,
    ANDROID_DATA: process.env.ANDROID_DATA,
  };
}

export type SkillsDiscoveryEnvironment = ReturnType<typeof captureSkillsDiscoveryEnvironment>;

export type SkillsSourcePlanInput = {
  workspaceDir: string;
  environment: SkillsDiscoveryEnvironment;
  options?: Omit<
    WorkspaceSkillSourcePlanOptions,
    "pluginMetadataSnapshot" | "pluginSkillRoots" | "agentSkillsDirs"
  >;
  pluginContributions?: PluginSkillContribution[];
  agentSkillsDirs?: string[];
};

/** Capture plan policy as plain data; it keys the plan cache and every planned source. */
export function captureSkillsSourcePlanInput(
  workspaceDir: string,
  options: WorkspaceSkillSourcePlanOptions,
): SkillsSourcePlanInput {
  const pluginMetadataSnapshot =
    options.pluginMetadataSnapshot ??
    getCurrentPluginMetadataSnapshotRuntime({
      config: options.config,
      workspaceDir,
      allowWorkspaceScopedSnapshot: true,
      allowSynchronousPolicyRead: false,
    });
  return {
    workspaceDir,
    environment: captureSkillsDiscoveryEnvironment(),
    options: {
      config: options.config,
      agentId: options.agentId,
      workspaceOnly: options.workspaceOnly,
      managedSkillsDir: options.managedSkillsDir,
      bundledSkillsDir: options.bundledSkillsDir,
      pluginSkillsDir: options.pluginSkillsDir,
    },
    ...(pluginMetadataSnapshot
      ? {
          pluginContributions: capturePluginSkillContributions({
            metadataSnapshot: pluginMetadataSnapshot,
            config: options.config,
          }),
          agentSkillsDirs: capturePluginAgentSkillsDirs({
            metadataSnapshot: pluginMetadataSnapshot,
            config: options.config,
          }),
        }
      : {}),
  };
}

export type SkillsDiscoverySourceSelection =
  | {
      kind: "selected";
      request: WorkspaceSkillSourceRequest;
      plan?: { input: SkillsSourcePlanInput; scope?: "gateway" };
    }
  | {
      kind: "planned";
      request: Omit<WorkspaceSkillSourceRequest, "sourcePlan">;
      plan: { input: SkillsSourcePlanInput };
    };

export type SkillsDiscoveryRequest = {
  key: string;
  selection: SkillsDiscoverySourceSelection;
};

export type SkillsDiscoveryResult = {
  key: string;
  sources: WorkspaceSkillSources;
  fingerprint: string;
  watchDirectories: string[];
  plan?: WorkspaceSkillSourcePlan;
};

export function resolveSkillsSourcePlan(
  input: SkillsSourcePlanInput,
  cache: PluginCache = createPluginCache(),
): WorkspaceSkillSourcePlan {
  return withPluginCache(cache, () => {
    const options = input.options;
    const pluginSkillRoots = options?.workspaceOnly
      ? []
      : input.pluginContributions
        ? resolvePluginSkillRootsFromContributions({
            contributions: input.pluginContributions,
            pluginSkillsDir: options?.pluginSkillsDir,
          })
        : resolvePluginSkillRoots({
            workspaceDir: input.workspaceDir,
            config: options?.config,
            pluginSkillsDir: options?.pluginSkillsDir,
          });
    return resolveWorkspaceSkillSourcePlan(input.workspaceDir, {
      ...options,
      pluginSkillRoots,
      ...(input.agentSkillsDirs ? { agentSkillsDirs: input.agentSkillsDirs } : {}),
    });
  });
}

export async function prepareResourceRootIdentity(
  skill: Skill,
): Promise<Skill["resourceRootIdentity"]> {
  if (
    skill.disableModelInvocation ||
    resolveSkillFileHost(skill) === "workspace" ||
    !path.isAbsolute(skill.filePath)
  ) {
    return undefined;
  }
  if (skill.resourceRootIdentity) {
    return skill.resourceRootIdentity;
  }
  try {
    // Follow the permitted root link; descendants remain confined by Root.read.
    const identity = await readDirectoryIdentity(`${path.dirname(skill.filePath)}${path.sep}.`);
    return {
      realPath: identity.realPath,
      dev: identity.dev.toString(),
      ino: identity.ino.toString(),
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** One bounded pass over the selected sources; shared roots are read once per pass. */
export async function scanSkillSources(
  requests: readonly SkillsDiscoveryRequest[],
): Promise<SkillsDiscoveryResult[]> {
  // Share physical inventory facts across workspaces, then discard them for the next pass.
  const pluginCache = createPluginCache();
  const batch: SkillSourceReadBatch = new Map();
  const plans = new Map<string, WorkspaceSkillSourcePlan>();
  const selectPlan = (sourceInput: SkillsSourcePlanInput) => {
    const key = JSON.stringify(sourceInput);
    const plan = plans.get(key) ?? resolveSkillsSourcePlan(sourceInput, pluginCache);
    plans.set(key, plan);
    return plan;
  };
  const results: SkillsDiscoveryResult[] = [];
  for (const { key, selection } of requests) {
    const resolvedPlan =
      selection.kind === "planned"
        ? selectPlan(selection.plan.input)
        : selection.plan
          ? selectPlan(selection.plan.input)
          : selection.request.sourcePlan;
    const sourceRequest = {
      ...selection.request,
      sourcePlan:
        selection.kind === "selected" && selection.plan?.scope === "gateway"
          ? splitSkillSourcePlan(resolvedPlan).gatewayPlan
          : resolvedPlan,
    };
    const sources = await readWorkspaceSkillSources(sourceRequest, batch);
    await Promise.all(
      [...sources.entries, ...sources.executionEntries].map(async ({ skill }) => {
        skill.resourceRootIdentity = await prepareResourceRootIdentity(skill);
      }),
    );
    // Fingerprints need precedence winners, not collision diagnostics.
    const entries = mergeSkillRecords(sources.entries, key, false);
    appendLowerPrecedenceSkillRecords(
      entries,
      mergeSkillRecords(sources.executionEntries, key, false),
      () => {},
    );
    // Generated plugin links are shared outputs; watch their canonical sources instead.
    const watchDirectories = new Set([
      ...sourceRequest.sourcePlan.roots.map((root) => root.dir),
      ...(sourceRequest.executionWorkspaceDir
        ? resolveWorkspaceSkillDirectories(sourceRequest.executionWorkspaceDir).map(
            (root) => root.dir,
          )
        : []),
    ]);
    const physicalRoots = [...watchDirectories].map((directory) => tryRealpath(directory));
    // Workspace entries retain configured paths; watch their admitted physical targets.
    for (const { skill } of [...sources.entries, ...sources.executionEntries]) {
      const target = tryRealpath(skill.baseDir);
      if (
        target &&
        !physicalRoots.some((directory) => directory && isPathInside(directory, target))
      ) {
        watchDirectories.add(target);
      }
    }
    results.push({
      key,
      sources,
      watchDirectories: [...watchDirectories],
      plan: selection.plan ? resolvedPlan : undefined,
      fingerprint: sha256Hex(JSON.stringify([entries, sources.runtime])),
    });
  }
  return results;
}
