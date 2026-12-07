import { createCliOnlyRuntimeError } from "../../agents/cli-only-runtime.js";
import type { EmbeddedAgentRunResult } from "../../agents/run-shared/types.js";
import { type WorkerTurnEnvironmentService } from "./worker-turn-failure.js";
import { type executeRemoteExecTurn } from "./workspace-result-finalize.js";

export async function executeWorkerTurn(
  _params: Omit<Parameters<typeof executeRemoteExecTurn>[0], "environments" | "runLocal"> & {
    environments: WorkerTurnEnvironmentService;
    assertRunCurrent: () => void;
    onTerminal: () => void;
    onReply: (result: EmbeddedAgentRunResult) => void;
  },
): ReturnType<typeof executeRemoteExecTurn> {
  throw createCliOnlyRuntimeError();
}
