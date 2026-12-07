import {
  ErrorCodes,
  errorShape,
  type PortalSummary,
  validatePortalCloseParams,
  validatePortalListParams,
  validatePortalOpenParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { ADMIN_SCOPE, WRITE_SCOPE } from "../operator-scopes.js";
import {
  createPortalOperations,
  redactPortalSummary,
  type GatewayPortalService,
} from "../portals/portal-service.js";
import { broadcastPortalChange, sessionPortalHandlers } from "./portals.session.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers, RespondFn } from "./types.js";
import { defineValidatedGatewayMethod } from "./validation.js";

function requirePortalService(
  context: Parameters<GatewayRequestHandlers[string]>[0]["context"],
  respond: RespondFn,
) {
  const service = context.portalService;
  if (!service) {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "portals unavailable"));
  }
  return service;
}

async function portalOperations(
  _options: GatewayRequestHandlerOptions,
  service: GatewayPortalService,
  environmentId?: string,
) {
  if (!environmentId) {
    return { operations: createPortalOperations(service), release() {} };
  }
  throw new Error("Conversation environments are unavailable");
}

async function mutatePortal(
  options: GatewayRequestHandlerOptions,
  environmentId: string | undefined,
  mutate: (portals: ReturnType<typeof createPortalOperations>) => Promise<unknown>,
) {
  const service = requirePortalService(options.context, options.respond);
  if (!service) {
    return;
  }
  let scope: Awaited<ReturnType<typeof portalOperations>> | undefined;
  try {
    scope = await portalOperations(options, service, environmentId);
    const result = await mutate(scope.operations);
    broadcastPortalChange(options.context, service);
    options.respond(true, result, undefined);
  } catch (error) {
    options.respond(
      false,
      undefined,
      errorShape(ErrorCodes.UNAVAILABLE, error instanceof Error ? error.message : String(error)),
    );
  } finally {
    scope?.release();
  }
}

export const portalHandlers: GatewayRequestHandlers = {
  ...sessionPortalHandlers,
  "portal.list": defineValidatedGatewayMethod(
    "portal.list",
    validatePortalListParams,
    async (options) => {
      const { params, respond, context, client } = options;
      const service = requirePortalService(context, respond);
      if (!service) {
        return;
      }
      const scopes = client?.connect.scopes ?? [];
      let portals: PortalSummary[];
      try {
        const scope = await portalOperations(options, service, params.environmentId);
        try {
          portals = scope.operations.list().portals;
        } finally {
          scope.release();
        }
      } catch (error) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, String(error)));
        return;
      }
      respond(
        true,
        {
          portals:
            scopes.includes(WRITE_SCOPE) || scopes.includes(ADMIN_SCOPE)
              ? portals
              : portals.map(redactPortalSummary),
        },
        undefined,
      );
    },
  ),
  "portal.open": defineValidatedGatewayMethod("portal.open", validatePortalOpenParams, (options) =>
    mutatePortal(options, options.params.environmentId, (portals) => portals.open(options.params)),
  ),
  "portal.close": defineValidatedGatewayMethod(
    "portal.close",
    validatePortalCloseParams,
    (options) =>
      mutatePortal(options, options.params.environmentId, (portals) =>
        portals.close(options.params.id),
      ),
  ),
};
