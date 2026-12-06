import type { AdmittedRunContext } from "../agents/admitted-run-context.js";
import type { ExecPolicyOverrides } from "../agents/exec-defaults.js";
import type { resolveSandboxRuntimeStatus } from "../agents/sandbox/runtime-status.js";
import type { SandboxContext } from "../agents/sandbox/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveUserPath } from "../utils.js";
import { registerMcpLoopbackClientGrantRevocationListener } from "./mcp-grant-store.js";

/**
 * The CLI bridge (loopback MCP) runs OpenClaw's coding tools inside the Gateway
 * process on behalf of an external CLI runtime. When the session is sandboxed,
 * those tools must use the session's sandbox exactly like the embedded runtime
 * does; otherwise file tools act on the Gateway host and exec has no runtime
 * (openclaw/openclaw#84942).
 *
 * A sandbox context is prepared once per client grant and released when the
 * grant is revoked, which happens when the CLI turn that minted it ends. The
 * loopback tool cache only lives for 30 seconds, so holding the context here
 * keeps one runtime reservation per run instead of one per tool listing.
 */

type SandboxRuntimeStatus = ReturnType<typeof resolveSandboxRuntimeStatus>;

export type LoopbackSandbox = {
  sandbox: SandboxContext;
  /** Workspace and cwd the coding tools must use, mirroring the embedded runtime. */
  workspaceDir: string;
};

/** Released without a grant (no revocation event can arrive), after this delay. */
const UNGRANTED_RELEASE_MS = 5 * 60_000;

const heldByGrant = new Map<string, Map<string, Promise<SandboxContext | null>>>();
let unregisterRevocation: (() => void) | undefined;

function ensureRevocationListener(): void {
  unregisterRevocation ??= registerMcpLoopbackClientGrantRevocationListener((event) => {
    releaseLoopbackGrantSandboxes(event.token);
  });
}

function disposeQuietly(pending: Promise<SandboxContext | null>): void {
  void pending.then(
    (context) => context?.[Symbol.dispose]?.(),
    () => undefined,
  );
}

/** Release every sandbox context held for a revoked loopback grant. */
export function releaseLoopbackGrantSandboxes(grantToken: string): void {
  const held = heldByGrant.get(grantToken);
  if (!held) {
    return;
  }
  heldByGrant.delete(grantToken);
  for (const pending of held.values()) {
    disposeQuietly(pending);
  }
}

/** Test helper: release everything and detach the revocation listener. */
export function resetLoopbackSandboxesForTest(): void {
  for (const token of [...heldByGrant.keys()]) {
    releaseLoopbackGrantSandboxes(token);
  }
  unregisterRevocation?.();
  unregisterRevocation = undefined;
}

export class LoopbackSandboxUnavailableError extends Error {
  constructor(agentId: string | undefined, cause?: unknown) {
    super(
      `This session is sandboxed, but no sandbox runtime is available for agent "${agentId ?? "unknown"}". ` +
        "The CLI bridge cannot honor the sandbox, so its coding tools are disabled instead of running on the Gateway host.",
      cause === undefined ? undefined : { cause },
    );
    this.name = "LoopbackSandboxUnavailableError";
  }
}

export type ResolveLoopbackSandboxParams = {
  config: OpenClawConfig;
  sandboxRuntime: SandboxRuntimeStatus;
  /** Session that owns the sandbox scope (the run session, as in the embedded runtime). */
  sessionKey: string | undefined;
  /** Host workspace the tools would otherwise use. */
  workspaceDir: string;
  execOverrides?: ExecPolicyOverrides;
  admittedRunContext?: AdmittedRunContext;
  grantToken?: string;
  /** Grant liveness; a revoked grant must not keep driving its sandbox. */
  isGrantCurrent?: () => boolean;
  /** Request liveness, checked around this preparation only. */
  assertCurrent: () => void;
  /** Injectable for tests. */
  resolveSandboxContext?: (
    params: import("../agents/sandbox/context.js").ResolveSandboxContextParams,
  ) => Promise<SandboxContext | null>;
};

function heldKey(params: ResolveLoopbackSandboxParams, workspaceDir: string): string {
  return JSON.stringify([params.sandboxRuntime.agentId, params.sessionKey ?? "", workspaceDir]);
}

/**
 * Prepare (or reuse) the sandbox context for a sandboxed loopback session.
 * Fails closed: a sandboxed session never receives host-bound coding tools.
 */
export async function resolveLoopbackSandbox(
  params: ResolveLoopbackSandboxParams,
): Promise<LoopbackSandbox> {
  const workspaceDir = resolveUserPath(params.workspaceDir);
  const resolve =
    params.resolveSandboxContext ??
    (await import("../agents/sandbox/context.js")).resolveSandboxContext;
  // Provisioning outlives this request; bind it to the grant, not to the request.
  const assertGrantCurrent = () => {
    if (params.isGrantCurrent && !params.isGrantCurrent()) {
      throw new Error("The CLI bridge grant for this sandbox was revoked.");
    }
  };
  const start = () =>
    resolve({
      config: params.config,
      agentId: params.sandboxRuntime.agentId,
      execOverrides: params.execOverrides,
      sessionKey: params.sessionKey,
      workspaceDir,
      assertCurrent: assertGrantCurrent,
      admittedRunContext: params.admittedRunContext,
      preparedRuntimeStatus: params.sandboxRuntime,
    });

  let pending: Promise<SandboxContext | null>;
  if (params.grantToken) {
    ensureRevocationListener();
    const key = heldKey(params, workspaceDir);
    let held = heldByGrant.get(params.grantToken);
    if (!held) {
      held = new Map();
      heldByGrant.set(params.grantToken, held);
    }
    const existing = held.get(key);
    if (existing) {
      pending = existing;
    } else {
      pending = start();
      held.set(key, pending);
      const grantToken = params.grantToken;
      // A failed preparation must not pin the failure for the rest of the run.
      pending.catch(() => {
        if (heldByGrant.get(grantToken)?.get(key) === pending) {
          heldByGrant.get(grantToken)?.delete(key);
        }
      });
    }
  } else {
    pending = start();
    const timer = setTimeout(() => disposeQuietly(pending), UNGRANTED_RELEASE_MS);
    timer.unref?.();
  }

  let sandbox: SandboxContext | null;
  try {
    sandbox = await pending;
  } catch (error) {
    throw new LoopbackSandboxUnavailableError(params.sandboxRuntime.agentId, error);
  }
  params.assertCurrent();
  if (!sandbox?.enabled) {
    throw new LoopbackSandboxUnavailableError(params.sandboxRuntime.agentId);
  }
  // Same projection as resolveAttemptWorkspaceSandbox: non-rw access and managed
  // worktrees operate in the sandbox's own workspace; rw keeps the host path,
  // which the sandbox mounts or bridges.
  const projected = sandbox.workspaceSource === "managed-worktree";
  const effectiveWorkspace =
    sandbox.workspaceAccess !== "rw" || projected
      ? (sandbox.workspaceCwd ?? sandbox.workspaceDir)
      : workspaceDir;
  return { sandbox, workspaceDir: effectiveWorkspace };
}
