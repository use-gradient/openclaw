import { describe, expect, it } from "vitest";
import { resolveSharedWorkspaceDir } from "./crabbox-sandbox-backend.js";
import { resolveCrabboxSandboxConfig } from "./crabbox-sandbox-config.js";

const params = (agentWorkspaceDir: string, workspaceAccess = "rw") =>
  ({ agentWorkspaceDir, cfg: { workspaceAccess } }) as Parameters<
    typeof resolveSharedWorkspaceDir
  >[1];

describe("crabbox sandbox shared workspace mount", () => {
  it("uses an agent workspace below the mount in place", () => {
    const config = { sharedWorkspaceMount: "/mnt/efs/" };
    expect(resolveSharedWorkspaceDir(config, params("/mnt/efs/workspaces/main"))).toBe(
      "/mnt/efs/workspaces/main",
    );
  });

  it("keeps the seeded per-scope copy otherwise", () => {
    expect(resolveSharedWorkspaceDir({}, params("/mnt/efs/workspaces/main"))).toBeUndefined();
    expect(
      resolveSharedWorkspaceDir({ sharedWorkspaceMount: "/mnt/efs" }, params("/home/u/workspace")),
    ).toBeUndefined();
    expect(
      resolveSharedWorkspaceDir({ sharedWorkspaceMount: "/mnt/efs" }, params("/mnt/efs-other/x")),
    ).toBeUndefined();
    expect(
      resolveSharedWorkspaceDir(
        { sharedWorkspaceMount: "/mnt/efs" },
        params("/mnt/efs/workspaces/main", "ro"),
      ),
    ).toBeUndefined();
  });

  it("validates the configured mount", () => {
    expect(resolveCrabboxSandboxConfig({ sandbox: { sharedWorkspaceMount: "/mnt/efs" } })).toEqual({
      sharedWorkspaceMount: "/mnt/efs",
    });
    expect(() => resolveCrabboxSandboxConfig({ sandbox: { sharedWorkspaceMount: "efs" } })).toThrow(
      /absolute/,
    );
    expect(() => resolveCrabboxSandboxConfig({ sandbox: { sharedWorkspaceMount: "/" } })).toThrow(
      /non-root/,
    );
  });
});
