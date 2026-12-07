import {
  ErrorCodes,
  validateUpdateHoldParams,
  validateUpdateReportParams,
  validateUpdateRunParams,
  validateUpdateRunsGetParams,
  validateUpdateRunsListParams,
  validateUpdateStatusParams,
  type UpdateHoldResult,
  type UpdateStatusResult,
} from "../../../packages/gateway-protocol/src/index.js";
import type { GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayHandler } from "./validation.js";

// The Gateway never updates itself: the deployment installs new releases. These handlers
// answer the Control UI's update surface with the same shapes an externally managed
// install reports (no update available, no recorded runs, update.run not advertised).
export const updateHandlers: GatewayRequestHandlers = {
  "update.status": defineValidatedGatewayHandler(
    "update.status",
    validateUpdateStatusParams,
    ({ respond }) => {
      const result: UpdateStatusResult = { sentinel: null, updateAvailable: null };
      respond(true, result);
    },
  ),
  "update.run": defineValidatedGatewayHandler(
    "update.run",
    validateUpdateRunParams,
    ({ respond }) => {
      respond(false, undefined, {
        code: ErrorCodes.UNAVAILABLE,
        message: "This Gateway is updated by its deployment, not from the Control UI.",
      });
    },
  ),
  "update.hold": defineValidatedGatewayHandler(
    "update.hold",
    validateUpdateHoldParams,
    ({ respond }) => {
      const result: UpdateHoldResult = { ok: false };
      respond(true, result);
    },
  ),
  "update.runs.get": defineValidatedGatewayHandler(
    "update.runs.get",
    validateUpdateRunsGetParams,
    ({ respond }) => {
      respond(true, { run: null });
    },
  ),
  "update.runs.list": defineValidatedGatewayHandler(
    "update.runs.list",
    validateUpdateRunsListParams,
    ({ respond }) => {
      respond(true, { runs: [] });
    },
  ),
  "update.report": defineValidatedGatewayHandler(
    "update.report",
    validateUpdateReportParams,
    ({ respond }) => {
      respond(false, undefined, {
        code: ErrorCodes.INVALID_REQUEST,
        message: "This failed update attempt is stale or unavailable.",
      });
    },
  ),
};
