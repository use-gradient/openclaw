import type { WorkerToolSurface } from "../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import type { WorkerTurnAdmissionParams } from "../../packages/gateway-protocol/src/schema/worker-turn-admission.js";
import type { ExecToolDefaults } from "../agents/bash-tools.exec-types.js";
import { createCliOnlyRuntimeError } from "../agents/cli-only-runtime.js";
import type { PreparedGitHubToolEnvironment } from "../agents/github-tool-identity.types.js";
import { type WorkerBrowserRuntime } from "./browser-runtime.js";
import { createWorkerComputerTool } from "./computer-runtime.js";
import { type WorkerLiveClient } from "./embedded-agent-live.runtime.js";
import { type WorkerTranscriptClient } from "./embedded-agent-transcript.runtime.js";
import type { createWorkerInferenceStreamAdapter } from "./inference-stream.runtime.js";
import type { WorkerLaunchPlan } from "./launch-descriptor.js";
import type { NativeRuntimeResolved } from "./native-runtime.js";
import { createWorkerGatewayToolProxies } from "./worker-gateway-tools.js";
import { type WorkerLocalMcpCall } from "./worker-local-mcp.js";

type RunWorkerEmbeddedTurnParams = Omit<
  WorkerLaunchPlan["assignment"],
  | "workspaceDir"
  | "github"
  | "transcript"
  | "liveEvents"
  | "computer"
  | "toolAuthority"
  | "inference"
> & {
  cwd: string;
  workerContainmentRoot: string;
  stateDir: string;
  github?: PreparedGitHubToolEnvironment;
  sessionId: string;
  sessionKey: string;
  inference: { stream: ReturnType<typeof createWorkerInferenceStreamAdapter> };
  nativeInference?: NativeRuntimeResolved;
  transcript: WorkerTranscriptClient;
  live: WorkerLiveClient;
  gatewayTools: Parameters<typeof createWorkerGatewayToolProxies>[1];
  toolSurface: WorkerToolSurface;
  allowedToolNames: readonly string[];
  mcpTools?: WorkerLaunchPlan["assignment"]["toolAuthority"]["mcpTools"];
  localMcp?: WorkerLocalMcpCall;
  execAuthority: WorkerLaunchPlan["assignment"]["toolAuthority"]["exec"];
  createApprovalTransport?: ExecToolDefaults["createApprovalTransport"];
  browserRuntime?: WorkerBrowserRuntime;
  computer?: Omit<Parameters<typeof createWorkerComputerTool>[0], "runId" | "registerRunCleanup">;
  signal?: AbortSignal;
  admitTurn?: (event: Omit<WorkerTurnAdmissionParams, "runEpoch">) => Promise<boolean>;
};

export async function runWorkerEmbeddedTurn(_params: RunWorkerEmbeddedTurnParams): Promise<void> {
  throw createCliOnlyRuntimeError();
}
