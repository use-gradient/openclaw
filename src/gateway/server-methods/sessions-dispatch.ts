import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { requireSessionKey } from "./sessions-shared.js";
import type { GatewayRequestHandlers, RespondFn } from "./types.js";

// This Gateway hosts no cloud workers. These methods stay in the method table for the
// frontend contract but are never advertised; direct calls get the unconfigured response.
function respondWorkerPlacementUnavailable(
  params: Record<string, unknown>,
  respond: RespondFn,
  operation: string,
): void {
  if (!requireSessionKey(params.key, respond)) {
    return;
  }
  respond(
    false,
    undefined,
    errorShape(ErrorCodes.INVALID_REQUEST, `${operation} is not configured`),
  );
}

export const sessionDispatchHandlers: GatewayRequestHandlers = {
  "sessions.dispatch": ({ params, respond }) =>
    respondWorkerPlacementUnavailable(params, respond, "cloud worker dispatch"),
  "sessions.move": ({ params, respond }) =>
    respondWorkerPlacementUnavailable(params, respond, "session placement move"),
  "sessions.reclaim": ({ params, respond }) =>
    respondWorkerPlacementUnavailable(params, respond, "cloud worker stop"),
};
