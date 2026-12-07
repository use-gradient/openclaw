import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { writeSkill } from "../test-support/e2e-test-helpers.js";
// mock-isolation: File discovery must not load the Gateway's writable database owner.
vi.mock("../../state/openclaw-state-db.js", () => {
  throw new Error("Skill discovery must not load the writable shared-state database owner");
});
// mock-isolation: Prepared roots must not load another plugin metadata inventory.
vi.mock("../../plugins/plugin-metadata-snapshot.js", () => {
  throw new Error("Prepared skill discovery must not load plugin metadata discovery");
});
// mock-isolation: Skill scans do not read or validate interactive preview bundles.
vi.mock("../loading/plugin-skill-bundle.js", () => {
  throw new Error("Skill discovery must not load plugin skill preview readers");
});
// mock-isolation: Ordinary skill scans do not need status cards or registry links.
vi.mock("../discovery/status-files.js", () => {
  throw new Error("Skill scans must not load status readers");
});

const temporary = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.unstubAllEnvs());

it("scans workspace and prepared plugin skills without loading metadata discovery", async () => {
  const workspaceDir = temporary.make("discovery-imports-");
  const skillRoot = path.join(workspaceDir, "skills");
  const skillDir = path.join(skillRoot, "fixture");
  await writeSkill({ dir: skillDir, name: "fixture", description: "Workspace instructions" });
  vi.stubEnv("PATH", "");
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(workspaceDir, "state"));

  const { captureSkillsDiscoveryEnvironment, resolveSkillsSourcePlan, scanSkillSources } =
    await import("./discovery.js");
  const { runSkillLibraryFilesystemTask } = await import("./discovery-filesystem.js");
  const results = await scanSkillSources([
    {
      key: "workspace",
      selection: {
        kind: "selected",
        request: {
          sourcePlan: {
            workspaceDir,
            managedSkillsDir: path.join(workspaceDir, "managed-skills"),
            pluginSkillRoots: [],
            roots: [{ dir: skillRoot, source: "openclaw-workspace", tier: "workspace" }],
          },
          limits: {
            maxCandidatesPerRoot: 10,
            maxSkillsLoadedPerSource: 10,
            maxSkillFileBytes: 1024,
          },
          additionalBins: [],
        },
      },
    },
  ]);
  expect(results).toMatchObject([
    {
      key: "workspace",
      sources: {
        entries: [
          {
            skill: {
              name: "fixture",
              description: "Workspace instructions",
              filePath: path.join(skillDir, "SKILL.md"),
            },
          },
        ],
        executionEntries: [],
        runtime: { platform: process.platform, bins: [] },
      },
    },
  ]);

  const plan = resolveSkillsSourcePlan({
    workspaceDir,
    environment: captureSkillsDiscoveryEnvironment(),
    pluginContributions: [
      { id: "fixture", origin: "config", rootDir: workspaceDir, roots: ["skills"] },
    ],
    options: {
      bundledSkillsDir: "",
      managedSkillsDir: path.join(workspaceDir, "managed-skills"),
      pluginSkillsDir: path.join(workspaceDir, "plugin-skills"),
    },
  });
  expect(plan).toMatchObject({
    pluginSkillRoots: [{ dir: skillRoot, rejectHardlinks: true }],
    roots: expect.arrayContaining([
      expect.objectContaining({ dir: skillRoot, source: "openclaw-extra", tier: "extra" }),
    ]),
  });
  await expect(
    runSkillLibraryFilesystemTask({
      kind: "selection",
      selections: [],
      revisions: [],
      stateDir: workspaceDir,
    }),
  ).resolves.toEqual({ kind: "selection", entries: [] });
});
