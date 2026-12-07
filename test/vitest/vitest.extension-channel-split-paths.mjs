// Test routing specs for channel plugins split into dedicated Vitest configs.
import { bundledPluginRoot } from "../../scripts/lib/bundled-plugin-paths.mjs";

const splitChannelExtensionShardSpecs = [];

export const splitChannelExtensionTestRoots = splitChannelExtensionShardSpecs.map((spec) =>
  bundledPluginRoot(spec.id),
);

export function resolveSplitChannelExtensionShard(root) {
  const normalizedRoot = root.replaceAll("\\", "/");
  return splitChannelExtensionShardSpecs.find(
    (spec) => bundledPluginRoot(spec.id) === normalizedRoot,
  );
}
