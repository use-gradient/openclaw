import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, onTestFinished } from "vitest";
import {
  bindOperatorModelExecution,
  prepareSystemAgentRunAdmission,
  type AdmittedRunOperatorAuthority,
} from "../admitted-run-context.js";
import { createTestOperatorAuthority } from "../admitted-run-context.test-support.js";
import { prepareOperatorModelPolicy } from "../operator-model-policy.js";
import { createAgentHarnessHostCapabilities } from "./host-capability.js";
type ModelPolicy = ReturnType<typeof prepareOperatorModelPolicy>;
type AccessGrants = Array<"daybreak_blue" | "daybreak_red">;
type RolePolicy = NonNullable<AdmittedRunOperatorAuthority["rolePolicy"]>;

const cfg = { agents: { defaults: { model: "fixture/a" } } };
const permittedModel = { provider: "fixture", model: "a" };
const deniedModel = "operator role cannot use this model";
const inactive = "no longer active";

function accessRole(cyber?: AccessGrants): RolePolicy {
  return {
    sessionAccessCap: "none",
    sandboxRequired: false,
    agents: "*",
    ...(cyber ? { accessPrograms: { cyber } } : {}),
  };
}

function createAuthority(
  modelPolicy: ModelPolicy | undefined,
  signal?: AbortSignal,
  rolePolicy?: RolePolicy,
  scopes = ["operator.write"],
) {
  const state = { holds: 0 };
  const source = createTestOperatorAuthority({
    profileId: "model-policy-fixture",
    scopes,
    rolePolicy,
    signal,
    modelPolicy,
    retain() {
      state.holds++;
      return () => {
        state.holds--;
      };
    },
  });
  return {
    source,
    state,
  };
}

it.each<{ grants: AccessGrants; required: boolean }>([
  { grants: [], required: true },
  { grants: ["daybreak_blue"], required: true },
  { grants: ["daybreak_red"], required: true },
  { grants: ["daybreak_blue", "daybreak_red"], required: false },
])("retains Access-only dispatch enforcement for $grants", async ({ grants, required }) => {
  const { source, state } = createAuthority(undefined, undefined, accessRole(grants));
  const admission = prepareSystemAgentRunAdmission(
    cfg,
    "access-only",
    "main",
    "test",
    undefined,
    source,
  );
  const host = createAgentHarnessHostCapabilities({
    attempt: {
      admittedRunContext: await admission.admit("plugin-harness", "fixture"),
      runId: "access-only",
      agentId: "main",
    },
    pluginId: "fixture",
    nativeModelPolicySupport: "exact",
  });
  const retained = expectDefined(host.capabilities.retainSourceAuthority?.(), "retained source");
  onTestFinished(() => {
    retained.release();
    host.close();
    admission.close();
    expect(state.holds).toBe(0);
  });
  host.close();
  admission.close();
  expect(retained.modelPolicyRequired).toBe(required);
  const bind = expectDefined(retained.bindModelExecution, "native dispatch binder");
  for (const cyberAccessProgram of ["standard", "daybreak_blue", "daybreak_red"] as const) {
    const execute = () => bind({ ...permittedModel, cyberAccessProgram });
    if (cyberAccessProgram === "standard" || grants.includes(cyberAccessProgram)) {
      const binding = expectDefined(execute(), "allowed execution");
      expect(binding.assertCurrent).not.toThrow();
      binding.release();
    } else {
      expect(execute).toThrow("operator role cannot use this Access level");
    }
  }
});

it("stops explicit Access bindings with the source", () => {
  const initial = prepareOperatorModelPolicy({
    cfg,
    policy: { allow: ["fixture/a", "openai/gpt-daybreak-blue-latest"] },
  });
  const controller = new AbortController();
  const authority = createAuthority(initial, controller.signal, accessRole(["daybreak_blue"]));
  const blue = bindOperatorModelExecution(authority.source, {
    ...permittedModel,
    cyberAccessProgram: "daybreak_blue",
  })!;
  const standard = bindOperatorModelExecution(authority.source, {
    ...permittedModel,
    cyberAccessProgram: "standard",
  })!;
  try {
    expect(blue.signal.aborted).toBe(false);
    expect(blue.assertCurrent).not.toThrow();
    expect(standard.signal.aborted).toBe(false);
    expect(standard.assertCurrent).not.toThrow();
    controller.abort(new Error("source stopped"));
    expect(blue.signal.aborted).toBe(true);
    expect(blue.assertCurrent).toThrow("source stopped");
  } finally {
    blue.release();
    standard.release();
  }
});

it.each([
  ["foreground", false],
  ["foreground", true],
  ["retained", false],
  ["retained", true],
] as const)(
  "retains native model bindings across foreground closure (%s owner, initial policy: %s)",
  async (owner, initialPolicy) => {
    const nativeConfig = {
      agents: { defaults: { model: { primary: "fixture/a", fallbacks: ["fixture/b"] } } },
    };
    const sourceAbort = new AbortController();
    const { source, state } = createAuthority(
      initialPolicy
        ? prepareOperatorModelPolicy({
            cfg: nativeConfig,
            policy: {},
            manifestPlugins: [],
          })
        : undefined,
      sourceAbort.signal,
    );
    const admission = prepareSystemAgentRunAdmission(
      nativeConfig,
      "native-model-execution",
      "main",
      "test",
      undefined,
      source,
    );
    const host = createAgentHarnessHostCapabilities({
      attempt: {
        admittedRunContext: await admission.admit("plugin-harness", "fixture"),
        runId: "native-model-execution",
        agentId: "main",
      },
      pluginId: "fixture",
      nativeModelPolicySupport: "exact",
    });
    const bindings: Array<
      NonNullable<ReturnType<NonNullable<typeof host.capabilities.bindModelExecution>>>
    > = [];
    const retained = owner === "retained" ? host.capabilities.retainSourceAuthority?.() : undefined;
    const siblingSource =
      owner === "retained" ? host.capabilities.retainSourceAuthority?.() : undefined;
    onTestFinished(() => {
      for (const binding of bindings) {
        binding.release();
      }
      retained?.release();
      siblingSource?.release();
      host.close();
      admission.close();
    });
    const bindFromHost = expectDefined(host.capabilities.bindModelExecution, "host model binding");
    const bind = expectDefined(
      owner === "retained" ? retained?.bindModelExecution : bindFromHost,
      "model binding",
    );
    if (owner === "retained") {
      expectDefined(siblingSource?.bindModelExecution, "independently retained model binding");
      expect(retained?.modelPolicyRequired).toBe(initialPolicy);
      host.close();
      admission.close();
    }
    if (initialPolicy) {
      expect(() => bind({ provider: "fixture", model: "denied" })).toThrow(deniedModel);
    }
    const acquire = (model: string, bindModel = bind) => {
      const binding = expectDefined(bindModel({ provider: "fixture", model }), "model execution");
      bindings.push(binding);
      return binding;
    };
    const a = acquire("a");
    const b = acquire("b");
    const current = acquire("b");
    const outsideDefaults = initialPolicy ? undefined : acquire("denied");
    const sibling = siblingSource?.bindModelExecution
      ? acquire("b", siblingSource.bindModelExecution)
      : undefined;

    host.close();
    admission.close();
    expect(state.holds).toBe(bindings.length + (retained ? 2 : 0));
    for (const binding of bindings) {
      expect(binding.signal.aborted).toBe(false);
      expect(binding.assertCurrent).not.toThrow();
    }
    expect(() => bindFromHost({ provider: "fixture", model: "b" })).toThrow(inactive);

    a.release();
    b.release();
    outsideDefaults?.release();
    expect(b.signal.aborted).toBe(false);
    expect(b.assertCurrent).toThrow(inactive);
    expect(current.assertCurrent).not.toThrow();

    if (retained && sibling) {
      expect(retained.modelPolicyRequired).toBe(initialPolicy);
      retained.release();
      expect(current.signal.aborted).toBe(true);
      expect(current.assertCurrent).toThrow(inactive);
      expect(() => retained.modelPolicyRequired).toThrow(inactive);
      expect(() => bind({ provider: "fixture", model: "b" })).toThrow(inactive);
      expect(sibling.signal.aborted).toBe(false);
      expect(sibling.assertCurrent).not.toThrow();
      expect(sourceAbort.signal.aborted).toBe(false);
      current.release();
    }
    const active = sibling ?? current;
    sourceAbort.abort(new Error("source stopped"));
    expect(active.signal.aborted).toBe(true);
    expect(active.assertCurrent).toThrow("source stopped");
    active.release();
    expect(active.assertCurrent).toThrow(inactive);
    retained?.release();
    siblingSource?.release();
    expect(state.holds).toBe(0);
  },
);
