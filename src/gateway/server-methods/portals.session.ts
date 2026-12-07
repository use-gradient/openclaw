import {
  ErrorCodes,
  errorShape,
  validateSessionPortalCloseParams,
  validateSessionPortalListParams,
  validateSessionPortalOpenParams,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  createPortalOperations,
  redactPortalSummary,
  type GatewayPortalService,
} from "../portals/portal-service.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayMethod } from "./validation.js";

// Session previews tunnel to an attached cloud worker environment; this Gateway hosts none.
function sessionPortalOwner(
  _options: GatewayRequestHandlerOptions,
  _environmentId: string,
): ReturnType<typeof createPortalOperations> {
  throw new Error("Session preview authority or transport is unavailable");
}

function sessionPortalError(error: unknown) {
  return errorShape(
    ErrorCodes.INVALID_REQUEST,
    error instanceof Error ? error.message : "Session preview request failed",
  );
}

export function broadcastPortalChange(
  context: Pick<GatewayRequestHandlerOptions["context"], "broadcast">,
  service: GatewayPortalService,
) {
  // Keep bearer credentials out of broad events. Existing authorized clients refetch them.
  context.broadcast(
    "portal.changed",
    {
      portals: service.list().map(redactPortalSummary),
    },
    { dropIfSlow: true },
  );
}

export const sessionPortalHandlers: GatewayRequestHandlers = {
  "portal.session.list": defineValidatedGatewayMethod(
    "portal.session.list",
    validateSessionPortalListParams,
    (options) => {
      const portals = sessionPortalOwner(options, options.params.environmentId);
      options.respond(true, portals.list());
    },
    sessionPortalError,
  ),
  "portal.session.open": defineValidatedGatewayMethod(
    "portal.session.open",
    validateSessionPortalOpenParams,
    async (options) => {
      const portals = sessionPortalOwner(options, options.params.environmentId);
      options.respond(true, await portals.open(options.params));
    },
    sessionPortalError,
  ),
  "portal.session.close": defineValidatedGatewayMethod(
    "portal.session.close",
    validateSessionPortalCloseParams,
    async (options) => {
      const portals = sessionPortalOwner(options, options.params.environmentId);
      options.respond(true, await portals.close(options.params.id));
    },
    sessionPortalError,
  ),
};
