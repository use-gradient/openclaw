/**
 *
 * It wires the Clack prompter to the setup wizard and restores terminal state
 * on every exit path so canceled setup cannot leave stdin paused.
 */
import type { RuntimeEnv } from "../runtime.js";
import { defaultRuntime } from "../runtime.js";
import { createClackPrompter } from "../wizard/clack-prompter.js";
import { runSetupWizard } from "../wizard/setup.js";
import { runInteractiveOnboarding } from "./onboard-interactive-runner.js";
import type { OnboardOptions } from "./onboard-types.js";

/** Runs the interactive setup wizard and maps user cancellation to exit code 1. */
export async function runInteractiveSetup(
  opts: OnboardOptions,
  runtime: RuntimeEnv = defaultRuntime,
) {
  const prompter = createClackPrompter();
  await runInteractiveOnboarding(
    async () => await runSetupWizard(opts, runtime, prompter),
    runtime,
  );
}
