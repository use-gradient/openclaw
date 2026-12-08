import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import { resetPluginRuntimeStateForTest } from "../plugins/runtime.js";
import * as cold from "../plugins/test-helpers/cold-plugin-fixtures.js";
import { buildAuthChoiceGroups, formatAuthChoiceChoicesForCli } from "./auth-choice-options.js";
import { listManifestInstalledChannelIds } from "./channel-setup/trusted-catalog.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

const makeTempDir = () => tempDirs.make("openclaw-command-cold-imports");

function metadataFixture() {
  const plugin = cold.createColdPluginFixture({ rootDir: makeTempDir() });
  const workspaceDir = makeTempDir();
  const config = cold.createColdPluginConfig(plugin.rootDir, plugin.pluginId);
  const env = cold.createColdPluginHermeticEnv(workspaceDir);
  return { plugin, params: { config, workspaceDir, env } };
}

afterEach(() => {
  clearPluginMetadataLifecycleCaches();
  resetPluginRuntimeStateForTest();
});

it("resolves channel setup metadata without importing plugin runtime", () => {
  const { plugin, params } = metadataFixture();
  const channels = listManifestInstalledChannelIds({ ...params, cfg: params.config });
  expect(channels).toContain(plugin.channelId);
  expect(cold.isColdPluginRuntimeLoaded(plugin)).toBe(false);
});

it("builds onboarding auth choices from manifest metadata without importing plugin runtime", () => {
  const { plugin, params } = metadataFixture();
  const choice = buildAuthChoiceGroups({ ...params, includeSkip: false })
    .groups.flatMap((group) => group.options)
    .find((option) => option.value === plugin.authChoiceId);
  expect(choice).toMatchObject({
    label: "Cold Provider API key",
    groupId: plugin.providerId,
  });
  expect(formatAuthChoiceChoicesForCli(params).split("|")).toContain(plugin.authChoiceId);
  expect(cold.isColdPluginRuntimeLoaded(plugin)).toBe(false);
});
