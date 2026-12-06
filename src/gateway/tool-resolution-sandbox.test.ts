import { afterEach, describe, expect, it, vi } from "vitest";
import type { SandboxContext } from "../agents/sandbox/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";

const revocationListeners = new Set<(event: { token: string }) => void>();
vi.mock("./mcp-grant-store.js", () => ({
  registerMcpLoopbackClientGrantRevocationListener: (
    listener: (event: { token: string }) => void,
  ) => {
    revocationListeners.add(listener);
    return () => revocationListeners.delete(listener);
  },
}));

const {
  LoopbackSandboxUnavailableError,
  releaseLoopbackGrantSandboxes,
  resetLoopbackSandboxesForTest,
  resolveLoopbackSandbox,
} = await import("./tool-resolution-sandbox.js");

type Params = Parameters<typeof resolveLoopbackSandbox>[0];

function sandboxContext(overrides: Partial<SandboxContext> = {}) {
  const dispose = vi.fn();
  const context = {
    enabled: true,
    workspaceAccess: "rw",
    workspaceDir: "/sandboxes/main",
    containerWorkdir: "/workspace",
    [Symbol.dispose]: dispose,
    ...overrides,
  } as unknown as SandboxContext;
  return { context, dispose };
}

function params(overrides: Partial<Params> = {}): Params {
  return {
    config: {} as OpenClawConfig,
    sandboxRuntime: { agentId: "main", sandboxed: true, mode: "all" } as Params["sandboxRuntime"],
    sessionKey: "agent:main:main",
    workspaceDir: "/home/user/.openclaw/workspace",
    grantToken: "grant-1",
    assertCurrent: () => undefined,
    ...overrides,
  };
}

afterEach(() => {
  resetLoopbackSandboxesForTest();
  revocationListeners.clear();
});

describe("resolveLoopbackSandbox", () => {
  it("builds the session's sandbox once per grant and passes the embedded inputs", async () => {
    const { context } = sandboxContext();
    const resolveSandboxContext = vi.fn(async () => context);
    const first = await resolveLoopbackSandbox(params({ resolveSandboxContext }));
    const second = await resolveLoopbackSandbox(params({ resolveSandboxContext }));

    expect(first.sandbox).toBe(context);
    expect(second.sandbox).toBe(context);
    expect(resolveSandboxContext).toHaveBeenCalledTimes(1);
    expect(resolveSandboxContext).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "main",
        sessionKey: "agent:main:main",
        workspaceDir: "/home/user/.openclaw/workspace",
        preparedRuntimeStatus: expect.objectContaining({ sandboxed: true }),
      }),
    );
  });

  it("keeps the host workspace for rw sandboxes and the sandbox workspace otherwise", async () => {
    const rw = await resolveLoopbackSandbox(
      params({ resolveSandboxContext: async () => sandboxContext().context }),
    );
    expect(rw.workspaceDir).toBe("/home/user/.openclaw/workspace");

    const none = await resolveLoopbackSandbox(
      params({
        grantToken: "grant-2",
        resolveSandboxContext: async () =>
          sandboxContext({ workspaceAccess: "none", workspaceCwd: "/sandboxes/main/cwd" }).context,
      }),
    );
    expect(none.workspaceDir).toBe("/sandboxes/main/cwd");

    const worktree = await resolveLoopbackSandbox(
      params({
        grantToken: "grant-3",
        resolveSandboxContext: async () =>
          sandboxContext({ workspaceSource: "managed-worktree" }).context,
      }),
    );
    expect(worktree.workspaceDir).toBe("/sandboxes/main");
  });

  it("releases the held sandbox when the grant is revoked", async () => {
    const { context, dispose } = sandboxContext();
    const resolveSandboxContext = vi.fn(async () => context);
    await resolveLoopbackSandbox(params({ resolveSandboxContext }));
    expect(revocationListeners.size).toBe(1);

    for (const listener of revocationListeners) {
      listener({ token: "grant-1" });
    }
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledTimes(1));

    // A later run with a new grant prepares its own context.
    await resolveLoopbackSandbox(params({ grantToken: "grant-4", resolveSandboxContext }));
    expect(resolveSandboxContext).toHaveBeenCalledTimes(2);
  });

  it("fails closed when the sandbox is unavailable instead of using the host", async () => {
    await expect(
      resolveLoopbackSandbox(params({ resolveSandboxContext: async () => null })),
    ).rejects.toBeInstanceOf(LoopbackSandboxUnavailableError);
    await expect(
      resolveLoopbackSandbox(
        params({
          grantToken: "grant-5",
          resolveSandboxContext: async () => sandboxContext({ enabled: false }).context,
        }),
      ),
    ).rejects.toBeInstanceOf(LoopbackSandboxUnavailableError);
  });

  it("does not pin a failed preparation for the rest of the run", async () => {
    const { context } = sandboxContext();
    const resolveSandboxContext = vi
      .fn<() => Promise<SandboxContext | null>>()
      .mockRejectedValueOnce(new Error("backend unavailable"))
      .mockResolvedValueOnce(context);
    await expect(resolveLoopbackSandbox(params({ resolveSandboxContext }))).rejects.toThrow(
      /cannot honor the sandbox/,
    );
    await expect(resolveLoopbackSandbox(params({ resolveSandboxContext }))).resolves.toMatchObject({
      sandbox: context,
    });
  });

  it("binds provisioning liveness to the grant, not to the first request", async () => {
    let grantCurrent = true;
    const resolveSandboxContext = vi.fn(async (input: { assertCurrent?: () => void }) => {
      input.assertCurrent?.();
      return sandboxContext().context;
    });
    await resolveLoopbackSandbox(
      params({ resolveSandboxContext, isGrantCurrent: () => grantCurrent }),
    );
    const assertCurrent = resolveSandboxContext.mock.calls[0]?.[0].assertCurrent;
    grantCurrent = false;
    expect(() => assertCurrent?.()).toThrow(/revoked/);
  });

  it("releases manually by grant token", async () => {
    const { context, dispose } = sandboxContext();
    await resolveLoopbackSandbox(params({ resolveSandboxContext: async () => context }));
    releaseLoopbackGrantSandboxes("grant-1");
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledTimes(1));
  });
});
