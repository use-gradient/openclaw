import {
  ErrorCodes,
  errorShape,
  validateSessionsStorageParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { getSessionColdStorageStatus } from "../../config/sessions/session-cold-storage-status.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  getSessionColdStorageMaintenanceStatus,
  requestGatewaySessionColdStorageMaintenance,
} from "../session-cold-storage-maintenance.js";
import type { GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayHandler } from "./validation.js";

const maintenanceError = (error: unknown) =>
  errorShape(ErrorCodes.INVALID_REQUEST, formatErrorMessage(error));

function createSessionStorageHandler(
  method: "sessions.storage.status" | "sessions.storage.run",
): GatewayRequestHandlers[string] {
  return defineValidatedGatewayHandler(
    method,
    validateSessionsStorageParams,
    async ({
      respond,
      context,
      sessionMutationAuthorization,
      sessionMutationCommitGuard,
      signal,
      hasCurrentClientAuthority,
    }) => {
      const agents = await getSessionColdStorageStatus(context.getRuntimeConfig());
      signal?.throwIfAborted();
      sessionMutationCommitGuard?.();
      sessionMutationAuthorization?.assertCurrent();
      if (hasCurrentClientAuthority?.() === false) {
        throw new Error("Chat history maintenance requester is no longer authorized");
      }
      if (method === "sessions.storage.run") {
        requestGatewaySessionColdStorageMaintenance(context.getRuntimeConfig);
      }
      respond(
        true,
        {
          agents,
          maintenance: getSessionColdStorageMaintenanceStatus(context.getRuntimeConfig),
        },
        undefined,
      );
    },
    maintenanceError,
  );
}

export const sessionMaintenanceHandlers: GatewayRequestHandlers = {
  "sessions.storage.status": createSessionStorageHandler("sessions.storage.status"),
  "sessions.storage.run": createSessionStorageHandler("sessions.storage.run"),
};
