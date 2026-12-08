import { expect, it } from "vitest";
import { asConfig, setupSecretsRuntimeSnapshotTestHooks } from "./runtime.test-support.ts";

const { prepareSecretsRuntimeSnapshot } = setupSecretsRuntimeSnapshotTestHooks();

function prepare(config: unknown, env = {}, allowUnavailableSecretOwners = false) {
  return prepareSecretsRuntimeSnapshot({
    config: asConfig(config),
    env,
    allowUnavailableSecretOwners,
    includeAuthStoreRefs: false,
    loadablePluginOrigins: new Map(),
  });
}

it("skips inactive core refs and emits diagnostics", async () => {
  const snapshot = await prepare({
    memory: {
      search: {
        enabled: false,
        remote: { apiKey: { source: "env", provider: "default", id: "DISABLED_MEMORY_API_KEY" } },
      },
    },
    agents: { defaults: {} },
    gateway: {
      auth: {
        mode: "token",
        password: { source: "env", provider: "default", id: "DISABLED_GATEWAY_PASSWORD" },
      },
    },
  });

  expect(snapshot.warnings.map(({ path }) => path)).toEqual(
    expect.arrayContaining(["memory.search.remote.apiKey", "gateway.auth.password"]),
  );
});
