// Setup inference verification tests keep noninteractive imports prompt-free.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { SetupInferenceConfigTarget } from "../system-agent/setup-inference-transition.js";
import { authCandidate, createEmptyWizardPrompter } from "./setup.credentials.test-support.js";

const mocks = vi.hoisted(() => ({
  repair: vi.fn(),
  verify: vi.fn(),
}));

vi.mock("../system-agent/setup-inference.js", () => ({
  verifySetupInferenceConfig: mocks.verify,
}));
vi.mock("./setup.model-auth.js", () => ({
  runSetupModelAuthStep: mocks.repair,
}));

import { offerLiveModelVerification } from "./setup.inference-verification.js";

type VerificationParams = Parameters<typeof offerLiveModelVerification>[0];
type VerificationOptions = Partial<
  Omit<VerificationParams, "config" | "configTarget" | "runtime" | "prompter">
>;

function verificationFixture(config: OpenClawConfig, options: VerificationOptions = {}) {
  const prompter = createEmptyWizardPrompter();
  const writeConfig = vi.fn(async (next: OpenClawConfig) => next);
  let current = structuredClone(config);
  const target: SetupInferenceConfigTarget = {
    write: async (next, writeOptions) => {
      const before = current;
      writeOptions.captureUndo(async () => {
        current = before;
        return { config: current, written: true };
      });
      current = await writeConfig(next);
      return current;
    },
    read: async () => ({ config: current, write: target.write }),
  };
  return {
    prompter,
    writeConfig,
    run: () =>
      offerLiveModelVerification({
        config,
        opts: {},
        prompter,
        runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
        ...options,
        assertCurrent: options.assertCurrent ?? (() => {}),
        configTarget: target,
      }),
  };
}

function expectNotCalled(...functions: ReturnType<typeof vi.fn>[]) {
  for (const fn of functions) {
    expect(fn).not.toHaveBeenCalled();
  }
}

const managedConfig: OpenClawConfig = {
  agents: { defaults: { model: "local-fixture/model" } },
  models: {
    providers: {
      "local-fixture": {
        baseUrl: "http://127.0.0.1:12345/v1",
        models: [],
        localService: { command: "/fixture/server" },
      },
    },
  },
};

describe("offerLiveModelVerification", () => {
  beforeEach(() => {
    mocks.repair.mockReset();
    mocks.verify.mockReset();
  });

  it("stops verification progress when the provider check rejects", async () => {
    const verificationError = new Error("provider network dropped");
    mocks.verify.mockRejectedValue(verificationError);
    const { run, prompter } = verificationFixture(
      { agents: { defaults: { model: { primary: "openai/gpt-5.6-sol" } } } },
      { opts: { nonInteractive: true }, required: true },
    );
    const stop = vi.fn();
    vi.mocked(prompter.progress).mockReturnValue({ stop, update: vi.fn() });
    await expect(run()).rejects.toBe(verificationError);
    expect(stop).toHaveBeenCalledOnce();
    expectNotCalled(vi.mocked(prompter.note), mocks.repair);
  });

  it("shows a chosen model's context warning in the Test & use note", async () => {
    const warning = "local/nemo has an effective context window of 8192 tokens.";
    mocks.verify.mockResolvedValue({ ok: true, modelRef: "local/nemo", latencyMs: 10, warning });
    const { run, prompter } = verificationFixture(
      { agents: { defaults: { model: { primary: "local/nemo" } } } },
      { opts: { nonInteractive: true }, required: true },
    );
    await expect(run()).resolves.toMatchObject({ verified: true, modelRef: "local/nemo" });
    expect(mocks.verify).toHaveBeenCalledWith(expect.objectContaining({ candidateSetup: true }));
    expect(prompter.note).toHaveBeenCalledWith(
      expect.stringContaining(warning),
      expect.any(String),
    );
  });

  it("reports when a repair candidate persisted its verified config", async () => {
    const repairedConfig: OpenClawConfig = {
      agents: { entries: { main: {} } },
      models: {
        providers: {
          openai: { apiKey: "test-key", baseUrl: "https://api.openai.com/v1", models: [] },
        },
      },
    };
    mocks.verify
      .mockResolvedValueOnce({ ok: false, status: "auth", error: "credential expired" })
      .mockResolvedValueOnce({ ok: true, modelRef: "openai/gpt-5.6", latencyMs: 10 });
    mocks.repair.mockResolvedValue(authCandidate(repairedConfig));
    const { run, prompter, writeConfig } = verificationFixture({
      agents: { entries: { main: {} } },
    });
    writeConfig.mockResolvedValue(repairedConfig);
    vi.mocked(prompter.confirm).mockResolvedValue(true);
    vi.mocked(prompter.select).mockResolvedValue("fix");
    await expect(run()).resolves.toEqual({
      config: repairedConfig,
      attempted: true,
      persisted: true,
      verified: true,
      modelRef: "openai/gpt-5.6",
    });
    expect(writeConfig).toHaveBeenCalledOnce();
  });

  it("requires managed local model verification and keeps a failed candidate uncommitted", async () => {
    const config = structuredClone(managedConfig);
    const { run, writeConfig, prompter } = verificationFixture(config, {
      initialCandidate: authCandidate(config),
    });
    mocks.verify.mockResolvedValue({
      ok: false,
      status: "format",
      error: "inference request failed",
    });
    mocks.repair.mockRejectedValue(new Error("repair cancelled"));
    await expect(run()).rejects.toThrow("repair cancelled");
    expectNotCalled(vi.mocked(prompter.confirm), vi.mocked(prompter.select), writeConfig);
    expect(mocks.verify).toHaveBeenCalledOnce();
  });

  it("leaves verification of an existing managed route optional", async () => {
    const config = structuredClone(managedConfig);
    const { run, prompter, writeConfig } = verificationFixture(config);
    vi.mocked(prompter.confirm).mockResolvedValue(false);
    expect(await run()).toMatchObject({ attempted: false, verified: false, persisted: false });
    expect(prompter.confirm).toHaveBeenCalledOnce();
    expectNotCalled(mocks.verify, writeConfig);
  });
});
