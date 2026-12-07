import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { build } from "tsdown";
import { expect, it } from "vitest";
import buildConfigs from "../../tsdown.config.ts";
import { createTempDirTracker } from "../helpers/temp-dir.js";
import { createScriptTestHarness } from "./test-helpers.js";

const configs = Array.isArray(buildConfigs) ? buildConfigs : [buildConfigs];
const { createTempDir } = createScriptTestHarness();
const handlersModule = "/src/state/openclaw-state-read-handlers.ts";
const registryModule = "/src/state/openclaw-agent-db-registry.read.ts";
const mixedStoreModule = "/src/agents/subagents/registry/subagent-registry.store.worker.ts";
const streamModules = [
  "/src/agents/subagents/registry/subagent-registry.store.restore.worker.ts",
  "/src/transcripts/store-export.worker.ts",
];
const hasModule = (ids: Iterable<string>, ...suffixes: string[]) =>
  [...ids].some((id) => suffixes.some((suffix) => id.endsWith(suffix)));

it("preserves installed native and asset locations when filesystem helpers are bundled", () => {
  const require = createRequire(import.meta.url);
  const packageRoot = path.dirname(require.resolve("@openclaw/fs-safe/package.json"));
  const root = fs.realpathSync(createTempDir("openclaw-reader-dependency-build-"));
  // The native dependency and its build run in the shipped reader's process boundary.
  const result = execFileSync(
    process.execPath,
    [
      "--import",
      "./scripts/tsx.mjs",
      "test/scripts/state-read-worker-dependency.test-support.mts",
      root,
    ],
    { encoding: "utf8" },
  );
  const observed = JSON.parse(result) as {
    helper: string;
    bundledNative: boolean;
    originalNative: boolean;
    manifestVersion: string;
    originalManifestVersion: string;
    packageErrors: string[];
  };
  expect(observed).toMatchObject({
    helper: path.join(packageRoot, "dist/windows-security-helper.exe"),
    bundledNative: observed.originalNative,
    manifestVersion: observed.originalManifestVersion,
    packageErrors: [],
  });
});
