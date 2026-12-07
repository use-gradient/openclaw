import { afterEach, beforeEach, vi } from "vitest";
import { testing as externalAuthTesting } from "../../agents/auth-profiles/external-auth.test-support.js";
import * as cli from "../../agents/cli-backends.test-support.js";
import * as exec from "./agent-runner-execution.test-support.js";

const state = await exec.setupAgentRunnerExecutionTestState();
const { mintReplyMessageActionTurnCapability } =
  await vi.importActual<typeof import("./agent-runner-utils.js")>("./agent-runner-utils.js");
const provider = "claude-cli";
const model = "claude-sonnet-4-6";

function cliCandidate(params: exec.FallbackRunnerParams, fallback = false) {
  return exec.runFallbackCandidate(
    params,
    provider,
    model,
    fallback
      ? exec.fallbackAttemptOptions(params, "unknown")
      : exec.initialFallbackAttemptOptions(params),
  );
}

beforeEach(() => {
  state.isCliProviderMock.mockImplementation((id) => id === provider);
  state.runWithModelFallbackMock.mockImplementation(cliCandidate);
  state.mintReplyMessageActionTurnCapabilityMock.mockImplementation(
    mintReplyMessageActionTurnCapability,
  );
  externalAuthTesting.setResolveExternalAuthProfilesForTest(() => []);
  cli.testing.setDepsForTest({
    resolveRuntimeCliBackends: cli.createClaudeCliBackends,
    resolvePluginSetupCliBackend: () => undefined,
  });
});

afterEach(() => externalAuthTesting.resetResolveExternalAuthProfilesForTest());
