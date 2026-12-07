import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { resetSystemEventsForTest } from "../infra/system-events.js";
import { setActiveDegradedSecretOwners } from "../secrets/runtime-degraded-state.js";
import { getActiveSecretsRuntimeSnapshot } from "../secrets/runtime.js";
import { withEnvAsync } from "../test-utils/env.js";
import { acquireTestPortBlock } from "../test-utils/port-claims.js";
import { installGatewayTestHooks, startTestGatewayServer, testState } from "./test-helpers.js";
import "./server-startup-secret-diagnostics.test-support.js";
import "./server-startup-secret-surfaces.test-support.js";

const { webSearchProviders } = vi.hoisted(() => {
  const credentialPath = "plugins.entries.google.config.webSearch.apiKey";
  return {
    webSearchProviders: [
      {
        pluginId: "google",
        id: "gemini",
        label: "Gemini",
        hint: "Gateway startup owner-isolation provider",
        envVars: ["GEMINI_API_KEY"],
        placeholder: "gemini-...",
        signupUrl: "https://example.com/gemini",
        autoDetectOrder: 20,
        credentialPath,
        inactiveSecretPaths: [credentialPath],
        getCredentialValue: (config: { apiKey?: unknown } | undefined) => config?.apiKey,
        setCredentialValue: (config: { apiKey?: unknown }, value: unknown) => {
          config.apiKey = value;
        },
        getConfiguredCredentialValue: (config: OpenClawConfig | undefined) => {
          const pluginConfig = config?.plugins?.entries?.google?.config;
          return pluginConfig && typeof pluginConfig === "object"
            ? (pluginConfig as { webSearch?: { apiKey?: unknown } }).webSearch?.apiKey
            : undefined;
        },
        setConfiguredCredentialValue: () => {},
        createTool: () => null,
      },
    ],
  };
});

vi.mock("../plugins/plugin-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/plugin-registry.js")>()),
  resolveManifestContractPluginIds: ({ contract }: { contract: string }) =>
    contract === "webSearchProviders" ? ["google"] : [],
  resolveManifestContractOwnerPluginId: ({ value }: { value: string }) =>
    value === "gemini" ? "google" : undefined,
}));

vi.mock("../plugins/web-provider-public-artifacts.explicit.js", () => ({
  resolveBundledExplicitWebSearchProvidersFromPublicArtifacts: () => webSearchProviders,
  resolveBundledExplicitWebFetchProvidersFromPublicArtifacts: () => [],
}));

vi.mock("../plugins/web-provider-public-artifacts.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/web-provider-public-artifacts.js")>()),
  resolveBundledWebSearchProvidersFromPublicArtifacts: () => webSearchProviders,
  resolveBundledWebFetchProvidersFromPublicArtifacts: () => [],
}));

vi.mock("../secrets/runtime-web-tools-fallback.runtime.js", () => ({
  runtimeWebToolsFallbackProviders: {
    resolvePluginWebSearchProviders: () => webSearchProviders,
    resolvePluginWebFetchProviders: () => [],
  },
}));

installGatewayTestHooks({ scope: "suite" });

async function writeConfig(config: OpenClawConfig): Promise<void> {
  const { writeConfigFile } = await import("../config/config.js");
  await writeConfigFile(config);
}

function baseConfig(): OpenClawConfig {
  return { gateway: { mode: "local", bind: "loopback", auth: { mode: "none" } } };
}

const envRef = (id: string) => ({ source: "env" as const, provider: "default", id });
const memorySearch = (id: string) => ({ search: { remote: { apiKey: envRef(id) } } });
const sandboxIdentity = (id: string) => ({ ssh: { identityData: envRef(id) } });
const openaiProvider = (apiKey: ReturnType<typeof envRef>) => ({
  providers: { openai: { apiKey, baseUrl: "https://api.openai.com/v1", models: [] } },
});
const elevenlabs = (apiKey: ReturnType<typeof envRef>) => ({
  providers: { elevenlabs: { apiKey } },
});
const googleSearch = (apiKey: ReturnType<typeof envRef>) => ({
  enabled: true,
  entries: { google: { enabled: true, config: { webSearch: { apiKey } } } },
});

function expectOwnerWarnings(warnings: unknown, paths: string[]) {
  expect(warnings).toEqual(
    expect.arrayContaining(
      paths.map((configPath) =>
        expect.objectContaining({ code: "SECRETS_OWNER_UNAVAILABLE", path: configPath }),
      ),
    ),
  );
}

describe("Gateway startup SecretRef owner isolation", () => {
  let server: Awaited<ReturnType<typeof startTestGatewayServer>> | undefined;

  async function start(auth = true) {
    const claim = await acquireTestPortBlock({ offsets: [0, 1, 2, 3, 4] });
    server = await startTestGatewayServer(claim, auth ? { auth: { mode: "none" } } : undefined);
    return claim.port;
  }

  async function expectReady(port: number) {
    const ready = await fetch(`http://127.0.0.1:${port}/readyz`);
    expect(ready.status).toBe(200);
    await expect(ready.json()).resolves.toMatchObject({ ready: true });
  }

  afterEach(async () => {
    await server?.close();
    server = undefined;
    setActiveDegradedSecretOwners([]);
    resetSystemEventsForTest();
  });

  it("reaches /readyz while isolating every optional owner family", async () => {
    await withEnvAsync(
      {
        GATEWAY_TOKEN_REF: "placeholder",
        GEMINI_API_KEY: "test-gemini-api-key",
        HEALTHY_MEMORY_KEY: "healthy-memory-key",
        HEALTHY_SANDBOX_IDENTITY: "healthy-sandbox-identity",
        OPENCLAW_TEST_ACTIVE_WEB_SEARCH_SECRET: undefined,
        MISSING_MEMORY_KEY: undefined,
        MISSING_SANDBOX_IDENTITY: undefined,
        MISSING_SKILL_KEY: undefined,
        MISSING_TTS_KEY: undefined,
        MISSING_UNUSED_PROVIDER_KEY: undefined,
        MISSING_WEBHOOK_TOKEN: undefined,
      },
      async () => {
        await writeConfig({
          ...baseConfig(),
          gateway: {
            ...baseConfig().gateway,
            auth: { mode: "token", token: envRef("GATEWAY_TOKEN_REF") },
          },
          secrets: { providers: { default: { source: "env" } } },
          tts: elevenlabs(envRef("MISSING_TTS_KEY")),
          models: openaiProvider(envRef("MISSING_UNUSED_PROVIDER_KEY")),
          tools: {
            media: {
              models: [{ provider: "openai", capabilities: ["audio"] }],
              audio: { enabled: true },
            },
            web: { search: { enabled: true, provider: "gemini" } },
          },
          memory: memorySearch("MISSING_MEMORY_KEY"),
          agents: {
            ownership: "explicit",
            defaults: {
              systemAgent: { agentId: "main" },
              sandbox: {
                mode: "all",
                backend: "ssh",
                ssh: {
                  target: "sandbox@example.com:22",
                  identityData: envRef("MISSING_SANDBOX_IDENTITY"),
                },
              },
            },
            entries: {
              main: { sandbox: sandboxIdentity("HEALTHY_SANDBOX_IDENTITY") },
              cold: { memory: memorySearch("HEALTHY_MEMORY_KEY") },
            },
          },
          cron: { webhookToken: envRef("MISSING_WEBHOOK_TOKEN") },
          skills: { entries: { cold: { apiKey: envRef("MISSING_SKILL_KEY") } } },
          plugins: googleSearch(envRef("OPENCLAW_TEST_ACTIVE_WEB_SEARCH_SECRET")),
        });
        testState.gatewayAuth = undefined;

        await expectReady(await start(false));
        const active = getActiveSecretsRuntimeSnapshot();
        expect(active?.config.gateway?.auth?.token).toBe("placeholder");
        expectOwnerWarnings(active?.warnings, [
          "models.providers.openai.apiKey",
          "tts.providers.elevenlabs.apiKey",
          "memory.search.remote.apiKey",
          "agents.defaults.sandbox.ssh.identityData",
          "cron.webhookToken",
          "skills.entries.cold.apiKey",
          "plugins.entries.google.config.webSearch.apiKey",
        ]);
      },
    );
  });

  it("still refuses startup when Gateway ingress auth cannot resolve", async () => {
    await withEnvAsync({ MISSING_GATEWAY_TOKEN: undefined }, async () => {
      await writeConfig({
        ...baseConfig(),
        gateway: {
          ...baseConfig().gateway,
          auth: { mode: "token", token: envRef("MISSING_GATEWAY_TOKEN") },
        },
      });
      testState.gatewayAuth = undefined;

      await expect(start(false)).rejects.toThrow(
        /Startup failed: required secrets are unavailable/,
      );
    });
  });
});
