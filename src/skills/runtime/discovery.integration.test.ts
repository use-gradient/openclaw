import { writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { setImmediate as nextImmediate } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { readInstalledSkill } from "../../agents/installed-skill-catalog.js";
import { prepareInstalledSkillCatalog } from "../../agents/installed-skill-runtime.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import * as directoryWatch from "../../infra/directory-watch-host.js";
import { pinConfigDir } from "../../utils.js";
import { prepareWorkspaceSkillStatus } from "../discovery/status.js";
import { resolveSkillDiscoveryLimits } from "../loading/skill-root-discovery.js";
import type { WorkspaceSkillSourceRequest } from "../loading/workspace-skill-sources.types.js";
import { writeSkill } from "../test-support/e2e-test-helpers.js";
import * as discovery from "./discovery.js";
import { completePassiveScan } from "./discovery.test-support.js";
import * as remoteRefresh from "./refresh-remote.js";
import { getSkillsResourceVersion, getSkillsSnapshotVersion } from "./refresh-state.js";
import {
  closeSkillsWatchers,
  ensureSkillsWatcher,
  prepareLocalSkillSources,
  prepareSkillSourcePlan,
  projectSkillSnapshot,
  refreshSkillsDiscovery,
} from "./refresh.js";

const temporary = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeSkillsWatchers(true);
    vi.unstubAllEnvs();
    pinConfigDir();
    vi.useRealTimers();
    cleanup();
  }),
);
let workspace: string;
beforeEach(() => {
  workspace = temporary.make("skills-discovery-");
  vi.useFakeTimers({
    toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  vi.setSystemTime(0);
});
function request(dir = workspace): WorkspaceSkillSourceRequest {
  const skills = path.join(dir, "skills");
  return {
    sourcePlan: {
      workspaceDir: dir,
      roots: [{ dir: skills, source: "openclaw-workspace", tier: "workspace" }],
      pluginSkillRoots: [],
      managedSkillsDir: skills,
    },
    limits: resolveSkillDiscoveryLimits(),
    additionalBins: [],
  };
}
const descriptions = async (input = request(), watch = true) =>
  (await prepareLocalSkillSources(input, { watch })).entries.map(
    (entry) => entry.skill.description,
  );
const write = (description: string, dir = workspace, relative = "skills/guide") =>
  writeSkill({ dir: path.join(dir, relative), name: path.basename(relative), description });
async function waitForLiveWatch(directory: string, workspaceDir = workspace) {
  const version = getSkillsResourceVersion(workspaceDir);
  const marker = path.join(directory, ".watch-ready");
  // Native registration can miss startup writes. Establish the live stream before
  // the single edit under test; missed events are covered by safety reconciliation.
  const pulse = setInterval(() => writeFileSync(marker, "ready"), 100);
  try {
    await expect
      .poll(() => getSkillsResourceVersion(workspaceDir), { timeout: 10_000 })
      .toBeGreaterThan(version);
  } finally {
    clearInterval(pulse);
    await fs.rm(marker, { force: true });
  }
}
function observeWatchAdmission() {
  const admitted = Promise.withResolvers<void>();
  const open = directoryWatch.watchDirectory;
  const watch = vi
    .spyOn(directoryWatch, "watchDirectory")
    .mockImplementation((dir, listener, recursive) => {
      // In-process native watches are live once registration returns.
      const opened = open(dir, listener, recursive);
      admitted.resolve();
      return opened;
    });
  return { watch, ready: admitted.promise };
}
function trackSettlement(promise: Promise<unknown>) {
  const settled = vi.fn();
  void promise.then(settled, settled);
  return settled;
}
function pauseAfter<T extends unknown[]>(operation: (...args: T) => Promise<void>) {
  const entered = createDeferred();
  const released = createDeferred();
  return {
    entered: entered.promise,
    release: released.resolve,
    run: async (...args: T) => {
      await operation(...args);
      entered.resolve();
      await released.promise;
    },
  };
}
/** Holds the next scan until released, then runs the real one. */
function holdNextScan() {
  const scanning = createDeferred();
  const release = createDeferred();
  const scan = discovery.scanSkillSources;
  vi.spyOn(discovery, "scanSkillSources").mockImplementationOnce(async (...args) => {
    scanning.resolve();
    await release.promise;
    return scan(...args);
  });
  return { scanning: scanning.promise, release: release.resolve };
}
const agentConfig = (entries: Record<string, { workspace: string }>) => ({
  agents: { entries },
  plugins: { enabled: false },
});
async function plannedSource(dir: string, options: Parameters<typeof prepareSkillSourcePlan>[1]) {
  const { plan, input } = await prepareSkillSourcePlan(dir, options);
  return {
    plan,
    read: () =>
      prepareLocalSkillSources(
        { ...request(dir), sourcePlan: plan, limits: resolveSkillDiscoveryLimits(options?.config) },
        { plan: { input } },
      ),
  };
}

it("publishes explicit additions, edits, and removals before refresh resolves", async () => {
  expect(await descriptions()).toEqual([]);
  for (const text of ["Added", "Edited", undefined]) {
    await (text ? write(text) : fs.rm(path.join(workspace, "skills"), { recursive: true }));
    await refreshSkillsDiscovery({ workspaceDir: workspace });
    expect(await descriptions()).toEqual(text ? [text] : []);
  }
});

it("serves published skills while discovery is scanning another workspace", async () => {
  await write("Published instructions");
  const source = request();
  expect(await descriptions(source)).toEqual(["Published instructions"]);
  const other = temporary.make("skills-pending-discovery-");
  await write("New workspace", other);
  const blocked = holdNextScan();
  const cold = descriptions(request(other));
  const coldSettled = trackSettlement(cold);
  let warm: Promise<string[]> | undefined;
  try {
    await blocked.scanning;
    warm = descriptions(source);
    const warmSettled = trackSettlement(warm);
    await nextImmediate();
    expect(warmSettled).toHaveBeenCalledOnce();
    expect(coldSettled).not.toHaveBeenCalled();
    expect(await warm).toEqual(["Published instructions"]);
  } finally {
    blocked.release();
    await Promise.allSettled([warm, cold]);
  }
  expect(await cold).toEqual(["New workspace"]);
});

it("does no discovery work during five unchanged minutes", async () => {
  await descriptions();
  const scans = vi.spyOn(discovery, "scanSkillSources");
  for (let minute = 0; minute < 5; minute++) {
    await vi.advanceTimersByTimeAsync(60_000);
    await Promise.all(scans.mock.results.map((result) => result.value));
  }
  expect(scans).not.toHaveBeenCalled();
});

it("discovers external edits without waiting for a periodic scan", async () => {
  vi.useRealTimers();
  const other = temporary.make("skills-discovery-other-");
  await write("Original");
  await write("Other original", other);
  expect(await descriptions()).toEqual(["Original"]);
  expect(await descriptions(request(other))).toEqual(["Other original"]);
  await waitForLiveWatch(path.join(workspace, "skills"));
  await waitForLiveWatch(path.join(other, "skills"), other);
  await write("First");
  await write("Final");
  await write("Other", other);
  await expect.poll(() => descriptions(), { timeout: 10_000 }).toEqual(["Final"]);
  await expect.poll(() => descriptions(request(other)), { timeout: 10_000 }).toEqual(["Other"]);
});

it("observes edits inside an admitted external symlink target", async () => {
  vi.useRealTimers();
  const external = temporary.make("skills-external-target-");
  const target = path.join(external, "guide");
  await writeSkill({ dir: target, name: "guide", description: "Original target" });
  await fs.mkdir(path.join(workspace, "skills"));
  await fs.symlink(target, path.join(workspace, "skills", "guide"), "junction");
  const input = request();
  input.sourcePlan.allowSymlinkTargets = [external];
  expect(await descriptions(input)).toEqual(["Original target"]);
  await waitForLiveWatch(target);
  await writeSkill({ dir: target, name: "guide", description: "Edited target" });
  await expect.poll(() => descriptions(input), { timeout: 10_000 }).toEqual(["Edited target"]);
});

it("applies config refresh and drops departed sources", async () => {
  const nextWorkspace = temporary.make("skills-config-successor-");
  const config = (dir: string) => agentConfig({ main: { workspace: dir } });
  await write("Original");
  await refreshSkillsDiscovery({ config: config(workspace), reason: "config-change" });
  expect(await descriptions()).toEqual(["Original"]);

  await write("Successor", nextWorkspace);
  await refreshSkillsDiscovery({ config: config(nextWorkspace), reason: "config-change" });
  expect(await descriptions(request(nextWorkspace))).toEqual(["Successor"]);

  const retiredVersion = getSkillsSnapshotVersion(workspace);
  await write("Departed change");
  await write("Current change", nextWorkspace);
  await completePassiveScan();
  expect(getSkillsSnapshotVersion(workspace)).toBe(retiredVersion);
  expect(await descriptions(request(nextWorkspace))).toEqual(["Current change"]);
});

it("batches fresh agent discovery without separate root-planning passes", async () => {
  const other = temporary.make("skills-batch-agent-");
  vi.stubEnv("OPENCLAW_BUNDLED_SKILLS_DIR", temporary.make("skills-batch-bundled-"));
  const config = agentConfig({ main: { workspace }, second: { workspace: other } });
  await Promise.all([write("Original"), write("Other", other)]);
  const scans = vi.spyOn(discovery, "scanSkillSources");
  const plans = vi.spyOn(discovery, "resolveSkillsSourcePlan");
  const instructions = async (workspaceDir: string, agentId: string) => {
    const prepared = await plannedSource(workspaceDir, { config, agentId });
    return (await prepared.read()).entries.find((entry) => entry.skill.name === "guide")?.skill
      .description;
  };
  for (const description of ["Original", "Edited"]) {
    await write(description);
    scans.mockClear();
    plans.mockClear();
    await refreshSkillsDiscovery({ config, reason: "config-change" });
    expect(scans).toHaveBeenCalledTimes(1);
    expect(await instructions(workspace, "main")).toBe(description);
    expect(await instructions(other, "second")).toBe("Other");
    expect(scans).toHaveBeenCalledTimes(1);
    expect(plans).not.toHaveBeenCalled();
  }
});

it.each([false, true])(
  "joins a concurrent reset before source registration (selected: %s)",
  async (selected) => {
    await write("Current instructions");
    const disposal = pauseAfter(remoteRefresh.disposeRemoteSkillsWatcher);
    const closing = pauseAfter(remoteRefresh.closeRemoteSkillsWatchers);
    vi.spyOn(remoteRefresh, "disposeRemoteSkillsWatcher").mockImplementationOnce(disposal.run);
    vi.spyOn(remoteRefresh, "closeRemoteSkillsWatchers").mockImplementationOnce(closing.run);
    const read = ensureSkillsWatcher({
      workspaceDir: workspace,
      ...(selected ? { sourcePlan: request().sourcePlan } : {}),
    });
    const settled = trackSettlement(read);
    let reset: Promise<void> | undefined;
    try {
      await disposal.entered;
      reset = refreshSkillsDiscovery({ reason: "config-change" });
      await closing.entered;
      disposal.release();
      await nextImmediate();
      expect(settled).not.toHaveBeenCalled();
      closing.release();
      await Promise.all([read, reset]);
      expect(await descriptions()).toEqual(["Current instructions"]);
    } finally {
      disposal.release();
      closing.release();
      await Promise.allSettled([read, reset]);
    }
  },
);

it("republishes a read whose registration a config refresh retired mid-scan", async () => {
  await write("Current instructions");
  const { scanning, release } = holdNextScan();
  const read = descriptions();
  await scanning;
  const reset = refreshSkillsDiscovery({ reason: "config-change" });
  release();
  await reset;
  expect(await read).toEqual(["Current instructions"]);
});

it("keeps watching disabled after config refresh supersedes a skill status read", async () => {
  await write("Original instructions");
  vi.stubEnv("OPENCLAW_BUNDLED_SKILLS_DIR", temporary.make("skills-watch-disabled-bundled-"));
  const config = {
    ...agentConfig({ main: { workspace } }),
    skills: { load: { watch: true } },
  };
  const disabledConfig = { ...config, skills: { load: { watch: false } } };
  setRuntimeConfigSnapshot(config);
  const { scanning, release } = holdNextScan();
  // skills.status first ensures discovery, then reads status using its captured config.
  const read = ensureSkillsWatcher({ workspaceDir: workspace, config, agentId: "main" }).then(() =>
    prepareWorkspaceSkillStatus(workspace, { config, agentId: "main" }),
  );
  let refresh: Promise<void> | undefined;
  try {
    await scanning;
    setRuntimeConfigSnapshot(disabledConfig);
    refresh = refreshSkillsDiscovery({
      config: disabledConfig,
      reason: "config-change",
    });
    release();
    await Promise.all([read, refresh]);
    expect((await read).report.skills).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "guide" })]),
    );
    const version = getSkillsSnapshotVersion(workspace);
    await write("Edited after watching was disabled");
    await completePassiveScan();
    expect(getSkillsSnapshotVersion(workspace)).toBe(version);
  } finally {
    release();
    await Promise.allSettled([read, refresh]);
    clearRuntimeConfigSnapshot();
  }
});

it("still fails a read whose registration a shutdown retired mid-scan", async () => {
  await write("Current instructions");
  const { scanning, release } = holdNextScan();
  const read = descriptions();
  await scanning;
  const closed = closeSkillsWatchers();
  // A shutdown retires the registration, so the resumed scan does not republish it.
  const outcome = expect(read).rejects.toThrow("Skills discovery was retired before publication");
  release();
  await outcome;
  await closed;
});

it("keeps each environment's plans and prompt paths separate", async () => {
  const firstHome = temporary.make("skills-first-home-");
  const secondHome = temporary.make("skills-second-home-");
  const writeManaged = (home: string, text: string) => write(text, home, ".openclaw/skills/guide");
  const config = { plugins: { enabled: false }, skills: { load: { extraDirs: ["~/extra"] } } };
  const useHome = (home: string) => {
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("OPENCLAW_HOME", path.join(home, "effective-home"));
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(home, ".openclaw"));
    vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
    vi.stubEnv("OPENCLAW_BUNDLED_SKILLS_DIR", path.join(home, "bundled"));
    pinConfigDir();
  };
  const prepare = async (home: string, description: string) => {
    await writeManaged(home, description);
    useHome(home);
    const planned = await plannedSource(workspace, { config });
    expect(planned.plan).toMatchObject({
      userHomeDir: home,
      stateDir: path.join(home, ".openclaw"),
      managedSkillsDir: path.join(home, ".openclaw", "skills"),
      bundledSkillsDir: path.join(home, "bundled"),
      roots: expect.arrayContaining([
        expect.objectContaining({ dir: path.join(home, "effective-home", "extra") }),
      ]),
    });
    const read = async () => (await planned.read()).entries.map(({ skill }) => skill.description);
    expect(await read()).toEqual([description]);
    return read;
  };
  const first = await prepare(firstHome, "First namespace");
  await prepare(secondHome, "Second namespace");
  await write("Second workspace", secondHome);
  const workspaceSources = await prepareLocalSkillSources(request(secondHome));
  const snapshot = await projectSkillSnapshot({
    workspaceDir: workspace,
    eligible: workspaceSources.entries,
  });
  expect(snapshot.prompt).toContain("~/skills/guide/SKILL.md");
  expect(snapshot.prompt).not.toContain(secondHome);

  // Passive rescans resolve every source's roots in the current process environment.
  useHome(firstHome);
  await writeManaged(firstHome, "First namespace updated");
  await completePassiveScan();
  expect(await first()).toEqual(["First namespace updated"]);
});

it("keeps watch=false passive state fixed while explicit refresh remains immediate", async () => {
  expect(await descriptions(request(), false)).toEqual([]);
  await write("Explicit only");
  await vi.advanceTimersByTimeAsync(120_000);
  expect(await descriptions(request(), false)).toEqual([]);
  await refreshSkillsDiscovery({ workspaceDir: workspace });
  expect(await descriptions(request(), false)).toEqual(["Explicit only"]);
});

it("refreshes companion authority after byte-identical skill directory replacement", async () => {
  const directory = path.join(workspace, "skills", "guide");
  await write("Unchanged instructions");
  await fs.writeFile(path.join(directory, "reference.md"), "Original companion");
  const { ready } = observeWatchAdmission();
  const original = await prepareLocalSkillSources(request());
  await ready;
  await completePassiveScan(50);
  const project = (sources: typeof original) =>
    projectSkillSnapshot({ workspaceDir: workspace, eligible: sources.entries });
  const bind = (snapshot: Awaited<ReturnType<typeof project>>) =>
    prepareInstalledSkillCatalog({ snapshot, workspaceDir: workspace });
  const snapshot = await project(original);
  const catalog = bind(snapshot);
  const version = getSkillsSnapshotVersion(workspace);
  await fs.rename(directory, path.join(temporary.make("retired-skill-"), "guide"));
  await write("Unchanged instructions");
  await fs.writeFile(path.join(directory, "reference.md"), "Replacement companion");
  await expect(readInstalledSkill(catalog, "guide", undefined, "reference.md")).rejects.toThrow();
  await completePassiveScan();
  expect(getSkillsSnapshotVersion(workspace)).toBeGreaterThan(version);
  const refreshed = await project(await prepareLocalSkillSources(request()));
  expect(refreshed.prompt).toBe(snapshot.prompt);
  await expect(
    readInstalledSkill(bind(refreshed), "guide", undefined, "reference.md"),
  ).resolves.toMatchObject({ content: "Replacement companion" });
});

it("rediscovers replaced workspaces and roots that disappear and return", async () => {
  await write("Original");
  expect(await descriptions(request(), false)).toEqual(["Original"]);
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const { watch, ready } = observeWatchAdmission();
  // Register the Windows observation on an already prepared source, so this
  // exercises its handle boundary without changing how discovery starts.
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try {
    expect(await descriptions()).toEqual(["Original"]);
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
  await ready;
  expect(watch).toHaveBeenCalledOnce();
  expect(watch.mock.calls[0]![0]).toBe(workspace);
  await fs.rename(workspace, path.join(temporary.make("skills-retired-"), "workspace"));
  for (const description of ["Replacement", undefined, "Recreated"]) {
    await (description
      ? write(description)
      : fs.rm(path.join(workspace, "skills"), { recursive: true }));
    await completePassiveScan();
    expect(await descriptions()).toEqual(description ? [description] : []);
  }
});

it.each([false, true])(
  "narrows Windows personal skill watches (initially missing=%s)",
  async (missing) => {
    const home = temporary.make("skills-personal-");
    const skills = path.join(home, ".agents", "skills");
    if (!missing) {
      await write("Personal", home, ".agents/skills/guide");
    }
    const input = request();
    input.sourcePlan.roots = [{ dir: skills, source: "openclaw-workspace", tier: "workspace" }];
    expect(await descriptions(input, false)).toEqual(missing ? [] : ["Personal"]);
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const { watch, ready } = observeWatchAdmission();
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      await descriptions(input);
      await ready;
      expect(watch.mock.calls.map(([directory, , recursive]) => [directory, recursive])).toEqual(
        missing
          ? [
              [skills, true],
              [path.dirname(skills), false],
              [home, false],
            ]
          : [[skills, true]],
      );
      if (missing) {
        await write("Created later", home, ".agents/skills/guide");
        watch.mock.calls.at(-1)![1]("rename", ".agents");
        await completePassiveScan();
        expect(await descriptions(input)).toEqual(["Created later"]);
        expect(watch.mock.calls.at(-1)?.[0]).toBe(skills);
      }
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  },
);

it("refreshes supporting resources without publishing an unchanged catalog", async () => {
  await write("Stable catalog");
  await descriptions();
  const version = getSkillsSnapshotVersion(workspace);
  const resources = getSkillsResourceVersion(workspace);
  await fs.writeFile(path.join(workspace, "skills", "guide", "helper.txt"), "changed");
  await completePassiveScan();
  await descriptions();
  expect(getSkillsSnapshotVersion(workspace)).toBe(version);
  expect(getSkillsResourceVersion(workspace)).toBeGreaterThan(resources);
});

it("invalidates an evicted workspace before accepting its next snapshot", async () => {
  await write("Original");
  const input = request();
  expect(await descriptions(input)).toEqual(["Original"]);
  const version = getSkillsSnapshotVersion(workspace);
  await Promise.all(
    Array.from({ length: 128 }, (_, index) => {
      const sourcePlan = {
        ...input.sourcePlan,
        workspaceDir: path.join(workspace, String(index)),
        roots: [],
      };
      return prepareLocalSkillSources({ ...input, sourcePlan });
    }),
  );
  expect(getSkillsSnapshotVersion(workspace)).toBeGreaterThan(version);
  await write("Changed while evicted");
  expect(await descriptions(input)).toEqual(["Changed while evicted"]);
});

it("discovers new agent-plugin children during the passive pass", async () => {
  const pluginRoot = path.join(workspace, "plugin");
  const skillRoot = path.join(pluginRoot, "skills");
  await write("First", skillRoot, "first");
  const input = request();
  const prepared = await prepareSkillSourcePlan(workspace, {
    config: { plugins: { enabled: false } },
    managedSkillsDir: path.join(workspace, "managed"),
    bundledSkillsDir: "",
    pluginSkillsDir: path.join(workspace, "plugin-links"),
  });
  const plan = {
    input: {
      ...prepared.input,
      pluginContributions: [
        {
          id: "fixture",
          origin: "workspace" as const,
          rootDir: pluginRoot,
          bundleFormat: "agent" as const,
          roots: ["skills"],
        },
      ],
    },
  };
  const names = async () =>
    (await prepareLocalSkillSources(input, { plan })).entries.map((entry) => entry.skill.name);
  expect(await names()).toContain("first");
  expect(await names()).not.toContain("second");
  await write("Second", skillRoot, "second");
  await completePassiveScan();
  expect(await names()).toContain("second");
});
