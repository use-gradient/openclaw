import type { GatewayRequestHandlerOptions as CoreHandler } from "openclaw/plugin-sdk/core";
import type { GatewayRequestHandlerOptions as RuntimeHandler } from "openclaw/plugin-sdk/gateway-runtime";
import type { getPluginRuntimeGatewayRequestScope } from "openclaw/plugin-sdk/plugin-runtime";
import { expectTypeOf } from "vitest";

// Preserve synchronous placement grant and GitHub OAuth contracts from the released Gateway context.
type Context = CoreHandler["context"];
expectTypeOf<RuntimeHandler["context"]>().toEqualTypeOf<Context>();
expectTypeOf<
  NonNullable<NonNullable<ReturnType<typeof getPluginRuntimeGatewayRequestScope>>["context"]>
>().toEqualTypeOf<Context>();
type Grants = NonNullable<NonNullable<Context>["placementStandingGrants"]>;
type ReleasedBinding = {
  pluginId: string;
  command: string;
  approvalScope: string;
  agentId: string;
  sessionKey: string;
  nodeId: string;
  pairingGeneration: string;
  sessionId: string;
  environmentId: string;
  ownerEpoch: number;
  placementGeneration: number;
  cwd: string;
};
type ReleasedBindingInput = Pick<
  ReleasedBinding,
  | "pluginId"
  | "command"
  | "approvalScope"
  | "agentId"
  | "sessionKey"
  | "nodeId"
  | "pairingGeneration"
>;
type ReleasedGrantResult =
  | {
      outcome: "consumed";
      grant: ReleasedBinding & { mintedByApprovalId: string; expiresAtMs: number };
    }
  | {
      outcome:
        | "no-grant"
        | "expired"
        | "approval-missing"
        | "approval-not-allow-always"
        | "placement-missing"
        | "placement-changed"
        | "node-changed"
        | "pairing-changed";
    };
type ReleasedGrants = {
  resolveBinding: (input: ReleasedBindingInput) => ReleasedBinding | null;
  retain: (
    grant: ReleasedBinding & {
      approvalId: string;
      nowMs: number;
      expiresAtMs: number | null;
    },
  ) => boolean;
  validate: (binding: ReleasedBinding) => ReleasedGrantResult;
  consume: (binding: ReleasedBinding) => ReleasedGrantResult;
};
expectTypeOf<ReleasedGrants>().toExtend<Grants>();
expectTypeOf<Pick<Grants, keyof ReleasedGrants>>().toEqualTypeOf<ReleasedGrants>();
type ReleasedPersonalConnectionAction = {
  owner: string;
  assertCurrent: () => void;
};
type ManagedGitHub = NonNullable<NonNullable<Context>["githubOAuthService"]>;
expectTypeOf<ReturnType<ManagedGitHub["cancelAuthorization"]>>().toEqualTypeOf<boolean>();
expectTypeOf<ReturnType<ManagedGitHub["retireProfile"]>>().toEqualTypeOf<void>();
expectTypeOf<Parameters<ManagedGitHub["cancelAuthorizationAsync"]>>().toEqualTypeOf<
  Parameters<ManagedGitHub["cancelAuthorization"]>
>();
expectTypeOf<Parameters<ManagedGitHub["retireProfileAsync"]>>().toEqualTypeOf<
  Parameters<ManagedGitHub["retireProfile"]>
>();
expectTypeOf<ReturnType<ManagedGitHub["cancelAuthorizationAsync"]>>().toEqualTypeOf<
  Promise<boolean>
>();
expectTypeOf<ReturnType<ManagedGitHub["retireProfileAsync"]>>().toEqualTypeOf<Promise<void>>();
type PersonalGitHub = NonNullable<NonNullable<Context>["githubOAuthService"]>["personal"];
expectTypeOf<Parameters<PersonalGitHub["cancelAuthorization"]>>().toEqualTypeOf<
  [action: ReleasedPersonalConnectionAction, requestId: string]
>();
expectTypeOf<Parameters<PersonalGitHub["disconnect"]>>().toEqualTypeOf<
  [action: ReleasedPersonalConnectionAction]
>();
expectTypeOf<ReturnType<PersonalGitHub["cancelAuthorization"]>>().toEqualTypeOf<boolean>();
expectTypeOf<ReturnType<PersonalGitHub["disconnect"]>>().toEqualTypeOf<void>();
expectTypeOf<Parameters<PersonalGitHub["cancelAuthorizationAsync"]>>().toEqualTypeOf<
  Parameters<PersonalGitHub["cancelAuthorization"]>
>();
expectTypeOf<Parameters<PersonalGitHub["disconnectAsync"]>>().toEqualTypeOf<
  Parameters<PersonalGitHub["disconnect"]>
>();
expectTypeOf<ReturnType<PersonalGitHub["cancelAuthorizationAsync"]>>().toEqualTypeOf<
  Promise<boolean>
>();
expectTypeOf<ReturnType<PersonalGitHub["disconnectAsync"]>>().toEqualTypeOf<Promise<void>>();
