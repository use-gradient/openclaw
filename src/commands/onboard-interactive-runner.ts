// Shared lifecycle handling for interactive onboarding entrypoints.
import { restoreTerminalState } from "../../packages/terminal-core/src/restore.js";
import type { RuntimeEnv } from "../runtime.js";
import { WizardCancelledError } from "../wizard/prompts.js";
import type { OnboardOptions } from "./onboard-types.js";

export { isTerminalInteractive as hasInteractiveOnboardingTty } from "../cli/terminal-interactivity.js";

export async function runInteractiveOnboarding(
  action: () => Promise<void>,
  runtime: RuntimeEnv,
): Promise<void> {
  let exitCode: number | null = null;
  try {
    await action();
  } catch (error) {
    if (error instanceof WizardCancelledError) {
      exitCode = 1;
      return;
    }
    throw error;
  } finally {
    // Keep stdin paused so non-daemon runs can exit cleanly (e.g. Docker setup).
    restoreTerminalState("setup finish", { resumeStdinIfPaused: false });
    if (exitCode !== null) {
      runtime.exit(exitCode);
    }
  }
}

export type GuidedOnboardingHandoff =
  | { next: "browser" }
  | { next: "foreground-gateway"; agentId?: string }
  | { workspace: string; next: "hatch"; local: boolean; agentId?: string }
  | { workspace: string; next: "chat"; agentName?: string };

export type GuidedOnboardingHandoffDeps = {
  runSystemAgentChat?: (
    workspace: string,
    runtime: RuntimeEnv,
    acceptRisk: boolean,
    agentName?: string,
  ) => Promise<void>;
};

export async function runGuidedOnboardingHandoff(
  handoff: GuidedOnboardingHandoff | null,
  opts: OnboardOptions,
  runtime: RuntimeEnv,
  deps: GuidedOnboardingHandoffDeps,
): Promise<void> {
  if (!handoff) {
    return;
  }
  if (handoff.next === "foreground-gateway") {
    const { runQuickstartForegroundGateway } = await import("./onboard-quickstart-host.js");
    await runQuickstartForegroundGateway({
      runtime,
      ...(handoff.agentId ? { agentId: handoff.agentId } : {}),
      ...(opts.suppressGatewayTokenOutput ? { suppressTokenOutput: true } : {}),
    });
    return;
  }
  if (handoff.next === "hatch") {
    runtime.log("Open the Control UI to chat with your agent: openclaw dashboard");
    return;
  }
  if (handoff.next === "browser") {
    return;
  }
  // Chat handoff: the remote-gateway flow finishes setup in its own chat.
  if (deps.runSystemAgentChat) {
    await deps.runSystemAgentChat(handoff.workspace, runtime, true, handoff.agentName);
  } else {
    runtime.log("Open the Control UI to finish setup: openclaw dashboard");
  }
}
