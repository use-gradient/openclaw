// OpenClaw command gate: prove inference before running one system-agent request.

import { requestExitAfterOneShotOutput } from "../cli/one-shot-exit.js";
import { formatErrorMessage } from "../infra/errors.js";
import { withConsoleSubsystemsSuppressed } from "../logging/console.js";
import { defaultRuntime, writeRuntimeJson, type RuntimeEnv } from "../runtime.js";
import type { BoundVerifySetupInferenceResult } from "../system-agent/setup-inference.js";
import type { SystemAgentCommandOptions } from "../system-agent/system-agent.js";

function failOneShotExecution(
  opts: SystemAgentCommandOptions,
  runtime: RuntimeEnv,
  error: unknown,
): void {
  const message = formatErrorMessage(error);
  if (opts.json) {
    writeRuntimeJson(runtime, { ok: false, error: message });
  } else {
    runtime.error(message);
  }
  if (!requestExitAfterOneShotOutput(runtime, 1)) {
    runtime.exit(1);
  }
}

/**
 * Run one OpenClaw request only after the configured default model completes a
 * real turn. Failures exit with a stable command operators can run to repair
 * the prerequisite.
 */
export async function runSystemAgentWithInference(
  opts: SystemAgentCommandOptions = {},
  runtime: RuntimeEnv = defaultRuntime,
): Promise<void> {
  if (opts.yes && !opts.message?.trim()) {
    failOneShotExecution(
      opts,
      runtime,
      new Error("OpenClaw --yes requires --message so approval is limited to one request."),
    );
    return;
  }
  const oneShot = Boolean(opts.json || opts.message?.trim() || opts.interactive === false);
  if (!oneShot) {
    runtime.error("Interactive OpenClaw chat is not available. Use --message for one command.");
    runtime.exit(1);
    return;
  }
  let inference: BoundVerifySetupInferenceResult;
  try {
    const { captureRuntimeConfigAsyncReader } = await import("../config/io.js");
    await captureRuntimeConfigAsyncReader()();
    const { activateStandaloneSetupSecrets } =
      await import("../system-agent/standalone-secrets-runtime.js");
    await activateStandaloneSetupSecrets();
    const { verifySetupInference } = await import("../system-agent/setup-inference.js");
    inference = await withConsoleSubsystemsSuppressed(() =>
      verifySetupInference({ runtime, bindSession: true }),
    );
  } catch (error) {
    return failOneShotExecution(opts, runtime, error);
  }
  if (inference.ok) {
    const { runSystemAgent } = await import("../system-agent/system-agent.js");
    try {
      await runSystemAgent({ ...opts, verifiedInference: inference.binding }, runtime);
    } catch (error) {
      return failOneShotExecution(opts, runtime, error);
    }
    requestExitAfterOneShotOutput(runtime);
    return;
  }

  const guidance = "Run `openclaw onboard` to connect and live-test AI first.";
  if (opts.json) {
    writeRuntimeJson(runtime, {
      ok: false,
      status: inference.status,
      error: `OpenClaw requires working inference: ${inference.error}`,
      guidance,
    });
  } else {
    runtime.error([`OpenClaw requires working inference: ${inference.error}`, guidance].join("\n"));
  }
  if (!requestExitAfterOneShotOutput(runtime, 1)) {
    runtime.exit(1);
  }
}
