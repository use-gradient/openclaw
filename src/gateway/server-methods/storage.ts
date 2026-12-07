import {
  type StorageLocationsProbeResult,
  validateStorageLocationsProbeParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { getLoadedRuntimePluginRegistry } from "../../plugins/active-runtime-registry.js";
import { probeStorageLocation } from "../../storage/locations.js";
import type { GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayMethod } from "./validation.js";

export const storageHandlers: GatewayRequestHandlers = {
  "storage.locations.probe": defineValidatedGatewayMethod(
    "storage.locations.probe",
    validateStorageLocationsProbeParams,
    async ({ params, context, respond }) => {
      const result: StorageLocationsProbeResult = await probeStorageLocation({
        name: params.name,
        config: context.getRuntimeConfig(),
        registry: getLoadedRuntimePluginRegistry() ?? { storageProviders: new Map() },
      });
      respond(true, result, undefined);
    },
  ),
};
