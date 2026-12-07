import { beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { runDaemonRestart } from "../cli/daemon-cli/lifecycle.js";
import * as configModule from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { RuntimeEnv } from "../runtime.js";
import { createInferenceConfigFixture } from "./inference-config.test-support.js";
import { SystemAgentInferenceUnavailableError } from "./inference-error.js";
import { createSystemAgentOverviewFixture } from "./overview.fixture.test-support.js";
import * as overviewModule from "./overview.js";
import { runSystemAgent, type RunSystemAgentOptions } from "./system-agent.js";
import { createSystemAgentTestRuntime } from "./system-agent.runtime.test-support.js";
import { createSystemAgentVerifiedInferenceTestFixture } from "./system-agent.test-helpers.js";
import type { SystemAgentVerifiedInferenceBinding } from "./verified-inference.js";

const plannerMock = vi.hoisted(() => vi.fn());
vi.mock("./assistant.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./assistant.js")>()),
  planSystemAgentCommand: plannerMock,
}));

const inferenceMocks = vi.hoisted(() => ({
  sharedVerifiedInference: undefined as SystemAgentVerifiedInferenceBinding | undefined,
}));
// mock-isolation: A rejected runner request must never reach the host daemon lifecycle.
vi.mock("../cli/daemon-cli/lifecycle.js", () => ({ runDaemonRestart: vi.fn() }));

vi.mock("../plugins/providers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/providers.js")>()),
  resolveOwningPluginIdsForModelRefs: vi.fn(() => []),
  resolveOwningPluginIdsForProviderRef: vi.fn(() => []),
}));

vi.mock("./verified-inference.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./verified-inference.js")>();
  return {
    ...actual,
    resolveSystemAgentVerifiedInferenceRoute: (
      ...args: Parameters<typeof actual.resolveSystemAgentVerifiedInferenceRoute>
    ) => {
      // Ordinary runner cases share one immutable verified fixture. Distinct
      // bindings still use the real resolver for route and apply-boundary drift.
      if (args[0] === inferenceMocks.sharedVerifiedInference) {
        return Promise.resolve(args[0].execution);
      }
      return actual.resolveSystemAgentVerifiedInferenceRoute(...args);
    },
  };
});

const overview = createSystemAgentOverviewFixture({ defaultModel: "openai/gpt-5.5" });

const verifiedConfig = {
  agents: {
    defaults: {
      model: "openai/gpt-5.5",
      models: { "openai/gpt-5.5": { agentRuntime: { id: "openclaw" } } },
    },
  },
} satisfies OpenClawConfig;
const changedConfig: OpenClawConfig = {
  agents: { defaults: { model: "anthropic/claude-opus-4-8" } },
};

let sharedFixture: Awaited<ReturnType<typeof createSystemAgentVerifiedInferenceTestFixture>>;
let configFixture: Awaited<ReturnType<typeof createInferenceConfigFixture>>;

beforeAll(async () => {
  sharedFixture = await createSystemAgentVerifiedInferenceTestFixture(verifiedConfig);
  inferenceMocks.sharedVerifiedInference = sharedFixture.binding;
});

const createVerifiedRunOptions = () => ({ verifiedInference: sharedFixture.binding });

function runner(runtime: RuntimeEnv, verified = createVerifiedRunOptions()) {
  return (options: Omit<RunSystemAgentOptions, "verifiedInference">) =>
    runSystemAgent({ ...verified, ...options }, runtime);
}

describe("runSystemAgent", () => {
  let runtime: RuntimeEnv;
  let lines: string[];
  const runMessage = (
    message: string,
    options: Omit<RunSystemAgentOptions, "verifiedInference" | "message"> = {},
  ) => runner(runtime)({ message, ...options });
  const currentVerifiedOptions = async () => {
    const snapshot = configFixture.snapshot;
    const fixture = await createSystemAgentVerifiedInferenceTestFixture(
      snapshot.runtimeConfig ?? snapshot.config,
      snapshot,
    );
    return { verifiedInference: fixture.binding };
  };
  beforeEach(async () => {
    ({ runtime, lines } = createSystemAgentTestRuntime());
    const overviewReader = vi
      .spyOn(overviewModule, "loadSystemAgentOverview")
      .mockResolvedValue(overview);
    onTestFinished(() => overviewReader.mockRestore());
    plannerMock.mockReset();
    const formatter = vi
      .spyOn(overviewModule, "formatSystemAgentOverview")
      .mockReturnValue("Default model: openai/gpt-5.5");
    onTestFinished(() => formatter.mockRestore());
    vi.mocked(runDaemonRestart).mockReset().mockResolvedValue(true);
    configFixture = await createInferenceConfigFixture(verifiedConfig);
    const reader = vi
      .spyOn(configModule, "readConfigFileSnapshot")
      .mockImplementation(configFixture.read);
    onTestFinished(() => reader.mockRestore());
  });

  it("uses the assistant planner only to choose typed operations", async () => {
    const onReady = vi.fn();
    plannerMock.mockResolvedValue({
      reply: "I can queue a Gateway restart.",
      command: "restart gateway",
      modelLabel: "openai/gpt-5.5",
    });
    await runMessage("the local bridge looks sleepy, poke it", { onReady });

    expect(runDaemonRestart).not.toHaveBeenCalled();
    expect(onReady).not.toHaveBeenCalled();
    expect(lines.join("\n")).toContain("[openclaw] planner: openai/gpt-5.5");
    expect(lines.join("\n")).toContain("[openclaw] interpreted: restart gateway");
    expect(lines.join("\n")).toContain("Plan: restart the Gateway. Say yes to apply.");
    expect(lines.indexOf("Default model: openai/gpt-5.5")).toBeLessThan(
      lines.findIndex((line) => line.includes("[openclaw] planner:")),
    );
  });

  it.each([
    "config set gateway.auth.token=very-secret",
    "config set gateway.auth.token=very-secret please",
    String.raw`config set gateway.auth.token\ very-secret please`,
    "config set-ref gateway.auth.tokenabcDEF123 env GATEWAY_TOKEN",
  ])(
    "keeps malformed config write %s away from the one-shot assistant planner",
    async (message) => {
      const planWithAssistant = plannerMock.mockResolvedValue({ command: "restart gateway" });

      await runMessage(message);

      expect(planWithAssistant).not.toHaveBeenCalled();
      expect(lines.join("\n")).toContain("Invalid config path");
      expect(lines.join("\n")).not.toContain("very-secret");
      expect(lines.join("\n")).not.toContain("abcDEF123");
    },
  );

  it("rechecks one-shot authority at the persistent apply boundary", async () => {
    const verified = await currentVerifiedOptions();
    let reads = 0;
    vi.mocked(configModule.readConfigFileSnapshot)
      .mockClear()
      .mockImplementation(async () => {
        reads += 1;
        if (reads === 4) {
          await configFixture.write(changedConfig);
        }
        return configFixture.read();
      });
    const run = runner(runtime, verified);
    plannerMock.mockResolvedValue({ command: "restart gateway" });

    await expect(
      run({
        message: "the bridge looks sleepy, restart it",
        yes: true,
      }),
    ).rejects.toMatchObject({
      message: expect.stringContaining("verified inference route changed"),
    });

    expect(runDaemonRestart).not.toHaveBeenCalled();
  });

  it("keeps exact one-shot parsing ahead of the assistant planner", async () => {
    const planWithAssistant = plannerMock.mockResolvedValue({ command: "restart gateway" });
    const onReady = vi.fn();
    await runMessage("models", { onReady });

    expect(planWithAssistant).not.toHaveBeenCalled();
    expect(onReady).not.toHaveBeenCalled();
    expect(lines.join("\n")).toContain("Default model:");
  });

  it.each([
    { name: "no plan", plan: null },
    { name: "invalid command", plan: { command: "invent a new operation" } },
  ])("fails a fuzzy one-shot when inference returns $name", async ({ plan }) => {
    plannerMock.mockResolvedValue(plan);
    await expect(runMessage("please make things nicer")).rejects.toBeInstanceOf(
      SystemAgentInferenceUnavailableError,
    );
  });

  it("prints a valid reply-only one-shot plan", async () => {
    plannerMock.mockResolvedValue({ reply: "The current setup is healthy." });
    await runMessage("explain the current setup");

    expect(lines).toEqual(["Default model: openai/gpt-5.5", "", "The current setup is healthy."]);
  });

  it("does not print a reply-only plan after its inference owner drifts", async () => {
    const run = runner(runtime, await currentVerifiedOptions());

    plannerMock.mockImplementation(async () => {
      await configFixture.write(changedConfig);
      return { reply: "stale reply" };
    });
    await expect(
      run({
        message: "explain the current setup",
      }),
    ).rejects.toBeInstanceOf(SystemAgentInferenceUnavailableError);
    expect(lines).not.toContain("stale reply");
  });
});
