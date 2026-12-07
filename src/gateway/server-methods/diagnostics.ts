import { getTrackedWorkerPoolSnapshot } from "../../infra/worker-cpu.js";
import { getCommandLaneDiagnostics } from "../../process/command-lane-diagnostics.js";
import { readGatewayResourceDiagnostics } from "../server/resource-diagnostics.js";
import type { GatewayRequestHandlers } from "./types.js";

export const diagnosticsHandlers: GatewayRequestHandlers = {
  "diagnostics.lanes": ({ respond }) => {
    respond(
      true,
      {
        ts: Date.now(),
        ...getCommandLaneDiagnostics(),
        ...getTrackedWorkerPoolSnapshot(),
        resources: readGatewayResourceDiagnostics(),
      },
      undefined,
    );
  },
};
