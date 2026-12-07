import { afterEach, describe, expect, it } from "vitest";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { createChannelTestPluginBase, createTestRegistry } from "../test-utils/channel-plugins.js";
import { createOpenClawTools } from "./openclaw-tools.js";
import { resolveRuntimeChannelPromptContext } from "./runtime-capabilities.js";

describe("registered sessions_spawn binding discovery", () => {
  afterEach(() => resetPluginRuntimeStateForTest());
});
