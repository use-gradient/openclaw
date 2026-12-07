import { normalizeSortedUniqueTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import {
  type EnvironmentSummary,
  type EnvironmentsListResult,
  ErrorCodes,
  errorShape,
  validateDesktopLaunchParams,
  validateDesktopObserveParams,
  validateDesktopReleaseParams,
  validateEnvironmentsDestroyParams,
  validateEnvironmentsListParams,
  validateEnvironmentsPrepareParams,
  validateEnvironmentsStatusParams,
  type DesktopObserveParams,
  validateEnvironmentsAdoptSuggestedProfileParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { NODE_DESKTOP_STREAM_COMMAND } from "../../shared/node-desktop-stream.js";
import type { NodeListNode } from "../../shared/node-list-types.js";
import { DesktopCredentialsRequiredError } from "../desktop/host-source-errors.js";
import { getNodeDesktopService } from "../desktop/node-source-context.js";
import {
  resolveDesktopObserveRequester,
  type DesktopObserveRequester,
} from "../desktop/observe-requester.js";
import { WRITE_SCOPE, authorizeOperatorScopesForRequiredScope } from "../method-scopes.js";
import { readKnownNodeCatalog } from "../node-catalog-read.js";
import {
  isNodeCommandAllowed,
  resolveNodeCommandAllowlist,
  resolveRequiredNodeCommandAuthority,
} from "../node-command-policy.js";
import { readNodeSessionWithheldCommands, type NodeSession } from "../node-registry.js";
import { respondError, respondUnavailableOnThrow } from "./response.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestContext, GatewayRequestHandlers, RespondFn } from "./types.js";
import { assertValidParams, defineValidatedGatewayHandler } from "./validation.js";

// This Gateway hosts no cloud workers, so there is never a worker profile to adopt.
const adoptSuggestedWorkerProfile = defineValidatedGatewayHandler(
  "environments.adoptSuggestedProfile",
  validateEnvironmentsAdoptSuggestedProfileParams,
  ({ respond }) => {
    respond(
      false,
      undefined,
      errorShape(ErrorCodes.UNAVAILABLE, "No cloud worker profile is available to configure"),
    );
  },
);

function respondDesktopObserveFailure(respond: RespondFn, error: unknown, fallback: string) {
  if (error instanceof DesktopCredentialsRequiredError) {
    respondError(respond, ErrorCodes.INVALID_REQUEST, error.message, {
      details: { code: error.detailCode, auth: error.auth },
    });
    return;
  }
  respondError(respond, ErrorCodes.UNAVAILABLE, error instanceof Error ? error.message : fallback);
}

async function respondDesktopObserve(params: {
  request: DesktopObserveParams;
  respond: RespondFn;
  context: GatewayRequestContext;
  requester?: DesktopObserveRequester;
}) {
  const { request, context, respond } = params;
  if (request.source.kind !== "environment") {
    const host = request.source.kind === "host";
    if (host && context.getRuntimeConfig().desktop?.host?.enabled !== true) {
      respondError(
        params.respond,
        ErrorCodes.INVALID_REQUEST,
        "gateway host desktop is disabled; enable the Desktop lab (config: desktop.host.enabled=true)",
      );
      return;
    }
    const options = {
      control: request.control ?? false,
      requester: params.requester,
      ...("credentials" in request && request.credentials
        ? { credentials: request.credentials }
        : {}),
    };
    const hostService = host ? context.hostDesktopService : undefined;
    const nodeService = host ? undefined : getNodeDesktopService(context);
    const observe =
      request.source.kind === "host"
        ? hostService?.observe.bind(hostService, options)
        : nodeService?.observe.bind(nodeService, { ...options, nodeId: request.source.nodeId });
    if (!observe) {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        host
          ? "gateway host desktop is unavailable in this Gateway runtime"
          : "node desktop service is unavailable; reconnect to the Gateway and retry",
      );
      return;
    }
    try {
      respond(true, await observe(), undefined);
    } catch (error) {
      respondDesktopObserveFailure(
        respond,
        error,
        host
          ? "gateway host desktop observe unavailable; verify the VNC server and retry"
          : "node desktop observe unavailable",
      );
    }
    return;
  }

  respondError(respond, ErrorCodes.INVALID_REQUEST, "unknown environmentId");
}

const GATEWAY_ENVIRONMENT: EnvironmentSummary = {
  id: "gateway",
  type: "local",
  label: "Gateway local",
  status: "available",
  platform: process.platform,
  sessionHost: true,
  trust: "persistent",
  capabilities: ["agent.run", "sessions", "tools", "workspace"],
};
function uniqueSortedStrings(...items: Array<readonly string[] | undefined>): string[] {
  return normalizeSortedUniqueTrimmedStringList(items.flatMap((item) => item ?? []));
}
function summarizeNodeEnvironment(
  node: NodeListNode,
  config: Parameters<typeof resolveNodeCommandAllowlist>[0],
  requiredCommands: readonly string[],
  liveNode: NodeSession | undefined,
): EnvironmentSummary {
  // Expose both declared capabilities and command names so older node
  // runtimes still advertise useful execution surfaces in one stable list.
  const capabilities = uniqueSortedStrings(node.caps, node.commands);
  const platform = node.platform?.trim();
  const allowlist =
    node.connected === true
      ? resolveNodeCommandAllowlist(config, {
          platform: node.platform,
          deviceFamily: node.deviceFamily,
          commands: node.commands,
          approvedCommands: node.commands,
        })
      : undefined;
  const invocableCommands = allowlist
    ? uniqueSortedStrings(node.commands)
        .filter(
          (command) =>
            command.length <= 128 &&
            isNodeCommandAllowed({ command, declaredCommands: node.commands, allowlist }).ok,
        )
        .slice(0, 128)
    : [];
  const desktop = invocableCommands.includes(NODE_DESKTOP_STREAM_COMMAND);
  const requiredNodeCommand =
    allowlist && liveNode
      ? resolveRequiredNodeCommandAuthority({
          nodeId: node.nodeId,
          requiredCommands,
          declaredCommands: liveNode.declaredCommands,
          effectiveCommands: liveNode.commands,
          withheldCommands: readNodeSessionWithheldCommands(liveNode),
          allowlist,
        })
      : undefined;
  return {
    id: `node:${node.nodeId}`,
    type: "node",
    label: node.displayName ?? node.nodeId,
    status: node.connected ? "available" : "unavailable",
    ...(platform ? { platform } : {}),
    sessionHost: node.sessionHost === true,
    ...(node.connected && node.workerHost?.deviceFolders === true
      ? { workerHost: { deviceFolders: true as const } }
      : {}),
    ...(node.workerSlots ? { workerSlots: { ...node.workerSlots } } : {}),
    ...(node.workerBundle ? { workerBundle: structuredClone(node.workerBundle) } : {}),
    ...(node.lastConnectedAtMs !== undefined ? { lastConnectedAtMs: node.lastConnectedAtMs } : {}),
    ...(node.lastDisconnectedAtMs !== undefined
      ? { lastDisconnectedAtMs: node.lastDisconnectedAtMs }
      : {}),
    ...(node.lastSeenAtMs !== undefined ? { lastSeenAtMs: node.lastSeenAtMs } : {}),
    ...(node.lastSeenReason ? { lastSeenReason: node.lastSeenReason } : {}),
    trust: "persistent",
    ...(desktop ? { desktop: true } : {}),
    ...(liveNode?.desktopAvailability
      ? { desktopAvailability: { ...liveNode.desktopAvailability } }
      : {}),
    ...(capabilities.length > 0 ? { capabilities } : {}),
    ...(invocableCommands.length > 0 ? { invocableCommands } : {}),
    ...(requiredNodeCommand ? { requiredNodeCommand } : {}),
    ...(node.issues?.length ? { issues: [...node.issues] } : {}),
  };
}
export async function listGatewayEnvironments(
  context: GatewayRequestContext,
  includeDesktopSetup = false,
): Promise<EnvironmentSummary[]> {
  const { nodes, connectedNodes } = await readKnownNodeCatalog(
    context.nodeRegistry,
    "environments",
  );
  const connectedNodesById = new Map(connectedNodes.map((node) => [node.nodeId, node]));
  const config = context.getRuntimeConfig();
  let gateway: EnvironmentSummary =
    config.desktop?.host?.enabled === true
      ? { ...GATEWAY_ENVIRONMENT, desktop: true }
      : GATEWAY_ENVIRONMENT;
  if (includeDesktopSetup && config.desktop?.host?.enabled !== true) {
    const { inspectHostDesktopSetup } = await import("../desktop/host-source.js");
    gateway = {
      ...gateway,
      desktopSetup: await inspectHostDesktopSetup({ config: config.desktop?.host }),
    };
  }
  return [
    gateway,
    ...nodes.map((node) =>
      summarizeNodeEnvironment(node, config, [], connectedNodesById.get(node.nodeId)),
    ),
  ];
}
export const environmentsHandlers: GatewayRequestHandlers = {
  "environments.adoptSuggestedProfile": adoptSuggestedWorkerProfile,
  "environments.list": async (options) => {
    const { params, respond, client, context } = options;
    if (!assertValidParams(params, validateEnvironmentsListParams, "environments.list", respond)) {
      return;
    }
    const scopes = client?.connect.scopes ?? [];
    const authority = readGatewayRequestMutationAuthority(options);
    if (params.runtimeId) {
      const access = authorizeOperatorScopesForRequiredScope(WRITE_SCOPE, scopes);
      if (!access.allowed) {
        respondError(respond, ErrorCodes.FORBIDDEN, `missing scope: ${access.missingScope}`);
        return;
      }
    }
    await respondUnavailableOnThrow(respond, async () => {
      const environments =
        params.projection === "profiles"
          ? []
          : await listGatewayEnvironments(context, params.includeDesktopSetup);
      authority.assertCurrent();
      const requiredProfile = context.getRuntimeConfig().cloudWorkers?.requiredProfile;
      const result: EnvironmentsListResult = {
        environments,
        ...(requiredProfile ? { requiredProfile } : {}),
      };
      respond(true, result, undefined);
    });
  },
  "environments.status": async (options) => {
    const { params, respond, context } = options;
    if (
      !assertValidParams(params, validateEnvironmentsStatusParams, "environments.status", respond)
    ) {
      return;
    }
    const authority = readGatewayRequestMutationAuthority(options);
    await respondUnavailableOnThrow(respond, async () => {
      const environment = (await listGatewayEnvironments(context)).find(
        (entry) => entry.id === params.environmentId,
      );
      authority.assertCurrent();
      respond(
        Boolean(environment),
        environment,
        environment ? undefined : errorShape(ErrorCodes.INVALID_REQUEST, "unknown environmentId"),
      );
    });
  },
  "environments.prepare": defineValidatedGatewayHandler(
    "environments.prepare",
    validateEnvironmentsPrepareParams,
    ({ respond }) =>
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        "cloud worker environments are not configured",
      ),
  ),
  "environments.destroy": defineValidatedGatewayHandler(
    "environments.destroy",
    validateEnvironmentsDestroyParams,
    ({ respond }) => respondError(respond, ErrorCodes.INVALID_REQUEST, "unknown environmentId"),
  ),
  "desktop.observe": defineValidatedGatewayHandler(
    "desktop.observe",
    validateDesktopObserveParams,
    ({ params, respond, context, client, hasCurrentClientAuthority }) =>
      respondDesktopObserve({
        request: params,
        respond,
        context,
        requester: resolveDesktopObserveRequester({ client, hasCurrentClientAuthority }),
      }),
  ),
  "desktop.launch": defineValidatedGatewayHandler(
    "desktop.launch",
    validateDesktopLaunchParams,
    ({ respond }) => respondError(respond, ErrorCodes.INVALID_REQUEST, "unknown environmentId"),
  ),
  "desktop.release": defineValidatedGatewayHandler(
    "desktop.release",
    validateDesktopReleaseParams,
    async ({ params, respond, client, hasCurrentClientAuthority }) => {
      const { releaseDesktopObserverToken } = await import("../desktop/observe-bridge.js");
      await respondUnavailableOnThrow(respond, async () => {
        const released = await releaseDesktopObserverToken(
          params.wsPath,
          resolveDesktopObserveRequester({ client, hasCurrentClientAuthority }),
        );
        respond(true, { released }, undefined);
      });
    },
  ),
};
