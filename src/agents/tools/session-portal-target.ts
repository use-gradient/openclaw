import {
  assertGatewayOwnerToolAuthority,
  resolveGatewayOwnerOnlyToolDenylist,
} from "../../security/dangerous-tools.js";
import type { AdmittedRunOperatorAuthority } from "../admitted-run-context.js";
import {
  bindActiveCronCreatorAuthorityResolver,
  bindCronManagementGrant,
  bindCronRequesterGrant,
} from "../cron-creator-authority-context.js";
import { AUTOMATIONS_TOOL_NAME } from "./automations-tool-name.js";

export type SessionPortalToolTarget = {
  sessionKey: string;
  agentId: string;
  environmentId: string;
  assertCurrent(): void;
};

export function prepareSessionPortalToolAccess(input: {
  sessionKey?: string;
  agentId?: string;
  sessionId?: string;
  senderIsOwner?: boolean;
  pluginExecutionAuthority?: AdmittedRunOperatorAuthority;
  isTurnTainted?: () => boolean;
  sandboxed: boolean;
  runId?: string;
  cronSelfRemoveOnlyJobId?: string;
}) {
  const cronCreatorAuthorityResolver = bindActiveCronCreatorAuthorityResolver(input.runId);
  // A scheduled run gets its self-scoped tool, not sender/administrator authority.
  // The tool action scope and Gateway admission still validate the current job.
  const hasAutomationGrant = Boolean(
    input.cronSelfRemoveOnlyJobId ||
    cronCreatorAuthorityResolver ||
    bindCronRequesterGrant(input.runId) ||
    bindCronManagementGrant(input.runId),
  );
  const sessionPortalTarget =
    input.senderIsOwner === false && !input.sandboxed
      ? prepareSessionPortalToolTarget(input)
      : undefined;
  // Sessions owns its assignment/control action gates; portal and automation
  // remain scoped exceptions. Other control-plane tools require owner authority.
  const operatorAuthority = input.pluginExecutionAuthority;
  // These tools already own narrower live authorization. The retained-admin
  // projection must not replace their scoped RPC or captured-target checks.
  const hasIndependentAuthority = (name: string) =>
    name === "sessions" ||
    (name === "portal" && sessionPortalTarget !== undefined) ||
    (name === AUTOMATIONS_TOOL_NAME && hasAutomationGrant);
  const ownerOnlyCoreToolDenylist = resolveGatewayOwnerOnlyToolDenylist(
    input.senderIsOwner,
    operatorAuthority,
    input.isTurnTainted?.(),
  ).filter((name) => !hasIndependentAuthority(name));
  return {
    sessionPortalTarget,
    ownerOnlyCoreToolDenylist,
    ownerToolCurrentAssertion: operatorAuthority
      ? (toolName: string) =>
          hasIndependentAuthority(toolName)
            ? undefined
            : () =>
                assertGatewayOwnerToolAuthority(
                  toolName,
                  input.senderIsOwner,
                  operatorAuthority,
                  input.isTurnTainted?.(),
                )
      : undefined,
    cronCreatorAuthorityResolver,
  };
}

/** Availability uses resident execution facts; the scoped RPC still authorizes every call. */
export function prepareSessionPortalToolTarget(_input: {
  sessionKey?: string;
  agentId?: string;
  sessionId?: string;
}): SessionPortalToolTarget | undefined {
  // Session previews tunnel to an attached cloud worker environment; this Gateway hosts none.
  return undefined;
}
