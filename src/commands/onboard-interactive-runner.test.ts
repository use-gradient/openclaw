import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { restoreTerminalState } from "../../packages/terminal-core/src/restore.js";
import { acquireGatewayLock } from "../infra/gateway-lock.js";
import { runGuidedOnboardingHandoff } from "./onboard-interactive-runner.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("node:fs") & { default: typeof import("node:fs") }
  >();
  const overrides = { existsSync: vi.fn(() => false) };
  return { ...actual, ...overrides, default: { ...actual.default, ...overrides } };
});
// mock-isolation: Prove the bootstrap lookup without preparing a real agent workspace.
vi.mock("../agents/workspace.js", () => ({ DEFAULT_BOOTSTRAP_FILENAME: "BOOTSTRAP.md" }));
// mock-isolation: Verify terminal restoration order without touching the test process TTY.
vi.mock("../../packages/terminal-core/src/restore.js", () => ({ restoreTerminalState: vi.fn() }));

let stateDir: string;
beforeEach(async () => {
  vi.clearAllMocks();
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-hatch-"));
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(stateDir, "openclaw.json"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(stateDir, { recursive: true, force: true });
});
const runtime = {
  log: vi.fn(),
  error: vi.fn(),
  exit: () => {
    throw new Error("Unexpected exit");
  },
};
afterAll(() => {
  vi.doUnmock("node:fs");
  vi.doUnmock("../agents/workspace.js");
  vi.doUnmock("../../packages/terminal-core/src/restore.js");
});

it.each([
  { local: false, bootstrap: false, agentId: undefined },
  { local: true, bootstrap: false, agentId: undefined },
  { local: false, bootstrap: true, agentId: "coordinator" },
])("launches the real hatch owner with its workspace and route: %j", async (scenario) => {
  vi.mocked(existsSync).mockReturnValue(scenario.bootstrap);
  await runGuidedOnboardingHandoff(
    {
      workspace: "/fixture/approved-workspace",
      next: "hatch",
      local: scenario.local,
      ...(scenario.agentId ? { agentId: scenario.agentId } : {}),
    },
    {},
    runtime,
    {},
  );
  expect(existsSync).toHaveBeenCalledWith("/fixture/approved-workspace/BOOTSTRAP.md");
  expect(launchTuiCli).toHaveBeenCalledExactlyOnceWith({
    deliver: false,
    ...(scenario.local ? { local: true } : {}),
    ...(scenario.agentId ? { session: `agent:${scenario.agentId}:main` } : {}),
    ...(scenario.bootstrap ? { message: expect.any(String) } : {}),
  });
  expect(restoreTerminalState).toHaveBeenNthCalledWith(1, "guided hatch tui", {
    resumeStdinIfPaused: false,
  });
  expect(restoreTerminalState).toHaveBeenNthCalledWith(2, "post guided hatch tui", {
    resumeStdinIfPaused: false,
  });
});
