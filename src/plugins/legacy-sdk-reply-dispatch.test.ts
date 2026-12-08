import { expect, it, vi } from "vitest";
import { buildTestCtx } from "../auto-reply/reply/test-ctx.js";
import { createLegacyPluginSdkReplyDispatch } from "./legacy-sdk-reply-dispatch.js";
import { LegacyPluginSdkResourceHost } from "./legacy-sdk-resource-host.js";

const { providerLoaded, buffered, plain } = vi.hoisted(() => ({
  providerLoaded: vi.fn(),
  buffered: vi.fn(),
  plain: vi.fn(),
}));

// mock-isolation: Count shared lazy provider loads without evaluating the real reply-dispatch graph.
vi.mock("../auto-reply/reply/provider-dispatcher.runtime.js", () => {
  providerLoaded();
  return {
    dispatchReplyWithBufferedBlockDispatcherCore: buffered,
    dispatchReplyWithDispatcherCore: plain,
  };
});

it("keeps host construction light and lazily delegates whole operations to raw runtimes", async () => {
  const host = new LegacyPluginSdkResourceHost(createLegacyPluginSdkReplyDispatch());
  const ctx = buildTestCtx({ Body: "hello", SessionKey: "agent:test:owner" });
  const params = { ctx, cfg: {}, dispatcherOptions: { deliver: async () => {} } };
  const result = { queuedFinal: false, counts: { tool: 0, block: 0, final: 1 } };
  const failure = new Error("synthetic provider failure");
  buffered.mockResolvedValue(result);
  plain.mockRejectedValue(failure);
  try {
    expect(providerLoaded).not.toHaveBeenCalled();
    await expect(
      host.invokeReplyDispatch((reply) => reply.dispatchReplyWithBufferedBlockDispatcher(params)),
    ).resolves.toBe(result);
    await expect(
      host.invokeReplyDispatch((reply) => reply.dispatchReplyWithDispatcher(params)),
    ).rejects.toBe(failure);
    expect(buffered).toHaveBeenCalledExactlyOnceWith(params);
    expect(plain).toHaveBeenCalledExactlyOnceWith(params);
    expect(providerLoaded).toHaveBeenCalledOnce();
  } finally {
    await host.close();
  }
});
