import { isControlUiClient } from "../../../packages/gateway-protocol/src/client-info.js";
import {
  ErrorCodes,
  errorShape,
  validatePluginsControlUiListParams,
  validatePluginsControlUiReloadParams,
  validatePluginsControlUiReportParams,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  listControlUiPluginCatalog,
  reportControlUiPluginActivation,
  reloadControlUiPluginCatalog,
} from "../control-ui-plugin-assets.js";
import { listControlUiPluginDescriptors } from "../control-ui-plugin-tabs.js";
import { respondError } from "./response.js";
import type { GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayHandler } from "./validation.js";

export const pluginsControlUiHandlers: GatewayRequestHandlers = {
  "plugins.controlUi.report": defineValidatedGatewayHandler(
    "plugins.controlUi.report",
    validatePluginsControlUiReportParams,
    ({ params, client, respond, context }) => {
      const live =
        client?.connId &&
        context.getClientConnIds?.((candidate) => candidate === client).has(client.connId);
      if (!live || !isControlUiClient(client.connect.client)) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "Activation reports require a connected Control UI",
        );
        return;
      }
      const rejectedPluginIds = params.reports
        .filter((report) => !reportControlUiPluginActivation(client, report))
        .map((report) => report.pluginId);
      if (rejectedPluginIds.length) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "Activation report is for an inactive browser revision",
          { details: { rejectedPluginIds } },
        );
        return;
      }
      respond(true, { ok: true });
    },
  ),
  // In-flight catalogs may finish with their selected record; asset reads recheck authority.
  "plugins.controlUi.list": defineValidatedGatewayHandler(
    "plugins.controlUi.list",
    validatePluginsControlUiListParams,
    async ({ respond, client }) => {
      const catalog = await listControlUiPluginCatalog();
      const inlineViews = listControlUiPluginDescriptors(client?.connect.scopes ?? []).flatMap(
        (descriptor) => {
          if (descriptor.surface !== "inline") {
            return [];
          }
          return [
            {
              pluginId: descriptor.pluginId,
              id: descriptor.id,
              label: descriptor.label,
              version: descriptor.version!,
            },
          ];
        },
      );
      respond(true, { ...catalog, ...(inlineViews.length ? { inlineViews } : {}) });
    },
    () => errorShape(ErrorCodes.UNAVAILABLE, "Control UI plugin catalog is unavailable"),
  ),
  "plugins.controlUi.reload": defineValidatedGatewayHandler(
    "plugins.controlUi.reload",
    validatePluginsControlUiReloadParams,
    async ({ params, respond, context }) => {
      const catalog = await reloadControlUiPluginCatalog(params.pluginId);
      context.broadcast("plugins.controlUi.changed", { revision: catalog.revision });
      respond(true, catalog);
    },
    () =>
      errorShape(
        ErrorCodes.UNAVAILABLE,
        "Control UI reload failed. Confirm the plugin is active, build its browser assets, and retry.",
      ),
  ),
};
