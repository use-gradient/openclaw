import type { createGatewayDispatchStartupTrace } from "./startup-trace.js";

export async function ensureCliEnvProxyDispatcher(): Promise<void> {
  try {
    const { hasEnvHttpProxyAgentConfigured } = await import("../infra/net/proxy-env.js");
    if (!hasEnvHttpProxyAgentConfigured()) {
      return;
    }
    const { ensureGlobalUndiciEnvProxyDispatcher } =
      await import("../infra/net/undici-global-dispatcher.js");
    ensureGlobalUndiciEnvProxyDispatcher();
  } catch {
    // Best-effort proxy bootstrap; CLI startup should continue without it.
  }
}

export async function bootstrapCliProxyBeforeDispatch(
  startupTrace: ReturnType<typeof createGatewayDispatchStartupTrace>,
  ensureDispatcher: boolean,
): Promise<void> {
  if (ensureDispatcher) {
    await startupTrace.measure("proxy-dispatcher", () => ensureCliEnvProxyDispatcher());
  }
}
