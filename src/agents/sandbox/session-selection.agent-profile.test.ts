import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { resolveSandboxRuntimeStatus } from "./runtime-status.js";
import { resolveSandboxSession } from "./session-selection.js";
import { resolveSandboxWorkspaceLayoutPaths } from "./shared.js";

type Status = ReturnType<typeof resolveSandboxRuntimeStatus>;

const config = {
  agents: { defaults: { sandbox: { mode: "all", scope: "agentProfile", workspaceAccess: "rw" } } },
} as unknown as OpenClawConfig;

function status(overrides: Partial<Status> = {}): Status {
  return {
    agentId: "main",
    sessionKey: "agent:main:main",
    classificationAgentId: "main",
    classificationSessionKey: "agent:main:main",
    mainSessionKey: "agent:main:main",
    mode: "all",
    sandboxed: true,
    sandboxRequired: false,
    toolPolicy: { allow: [], deny: [] },
    ...overrides,
  } as Status;
}

describe("agentProfile sandbox scope", () => {
  it("gives each session creator its own runtime on the shared agent workspace", async () => {
    const alice = await resolveSandboxSession({
      config,
      sessionKey: "agent:main:a",
      preparedRuntimeStatus: status({ creatorProfileId: "profile-alice" }),
    });
    const bob = await resolveSandboxSession({
      config,
      sessionKey: "agent:main:b",
      preparedRuntimeStatus: status({ creatorProfileId: "profile-bob" }),
    });
    const aliceAgain = await resolveSandboxSession({
      config,
      sessionKey: "agent:main:c",
      preparedRuntimeStatus: status({ creatorProfileId: "profile-alice" }),
    });
    expect(alice?.cfg.scope).toBe("agent");
    expect(alice?.cfg.workspaceAccess).toBe("rw");
    expect(alice?.runtime.isolationSubject).toEqual({
      kind: "profile",
      profileId: "profile-alice",
    });

    const layout = (selected: typeof alice) =>
      resolveSandboxWorkspaceLayoutPaths({
        cfg: selected!.cfg,
        rawSessionKey: selected!.rawSessionKey,
        agentId: "main",
        isolationSubject: selected!.runtime.isolationSubject,
        workspaceDir: "/mnt/efs/workspaces/main",
      });
    // One runtime per creator, reused across that creator's sessions...
    expect(layout(alice).scopeKey).not.toBe(layout(bob).scopeKey);
    expect(layout(alice).scopeKey).toBe(layout(aliceAgain).scopeKey);
    // ...while everyone edits the same agent workspace.
    expect(layout(alice).workspaceDir).toBe("/mnt/efs/workspaces/main");
    expect(layout(bob).workspaceDir).toBe("/mnt/efs/workspaces/main");
  });

  it("falls back to the shared agent runtime for sessions without a profile creator", async () => {
    const selected = await resolveSandboxSession({
      config,
      sessionKey: "agent:main:cron",
      preparedRuntimeStatus: status(),
    });
    expect(selected?.cfg.scope).toBe("agent");
    expect(selected?.runtime.isolationSubject).toBeUndefined();
  });
});
