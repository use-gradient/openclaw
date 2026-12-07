import { execFile } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, test, vi } from "vitest";
import type { SessionsCreateResult } from "../../packages/gateway-protocol/src/schema/sessions.js";
import { captureMethodCall } from "../../test/helpers/capture-method-call.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  findLiveRegistryWorktreeByOwner,
  getRegistryWorktree,
} from "../agents/worktrees/registry.test-support.js";
import { managedWorktrees, ManagedWorktreeService } from "../agents/worktrees/service.js";
import { loadSessionEntry, loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import { isSessionMutationActive } from "../sessions/session-controller.lifecycle.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { createDeferredCore } from "../shared/deferred.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { disposeSessionReadContexts } from "./server-methods/sessions-read-cache.test-support.js";
import { soloClient } from "./server-methods/sessions-sharing.test-support.js";
import {
  copyGitWorkspace,
  createGitWorkspace,
} from "./server.sessions.create.projects.test-support.js";
import {
  setupSessionCreateTestHarness,
  sessionDiffBaselineMocks,
  chatSendOwner,
  requireNonEmptyString,
} from "./server.sessions.create.test-support.js";
import { loadGatewayTestConfig } from "./test-helpers.config-runtime.js";
import { agentCommandMock, mockGetReplyFromConfigOnce, rpcReq, testState } from "./test-helpers.js";
import { releaseGatewaySessionStoreFixture } from "./test/server-sessions-resources.test-helpers.js";
import { getGatewayConfigModule, directSessionReq } from "./test/server-sessions.test-helpers.js";

let gitWorkspaceTemplate: string;
const { createSessionStoreDir, openClient } = setupSessionCreateTestHarness(async (makeTempDir) => {
  gitWorkspaceTemplate = await createGitWorkspace(makeTempDir("openclaw-session-git-template-"));
});
const execFileAsync = promisify(execFile);
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const git = (cwd: string, ...args: string[]) => execFileAsync("git", ["-C", cwd, ...args]);
const createWorkspace = (prefix: string) =>
  copyGitWorkspace(gitWorkspaceTemplate, tempDirs.make(prefix));
const adminOptions = { client: { connect: { scopes: ["operator.admin"] } } as never };
const createSession = (
  params: Record<string, unknown>,
  options: Parameters<typeof directSessionReq<SessionsCreateResult>>[2] = adminOptions,
) =>
  directSessionReq<SessionsCreateResult>(
    "sessions.create",
    { agentId: "main", ...params },
    options,
  );

async function removeLiveWorktree(id?: string) {
  if (id && getRegistryWorktree(process.env, id)?.removedAt === undefined) {
    await managedWorktrees.remove({ id, reason: "test-cleanup", allowSnapshotLoss: true });
  }
}

test("sessions.create fences the first workspace write behind its diff baseline", async () => {
  const workspace = await createWorkspace("openclaw-session-diff-first-write-");
  await fs.appendFile(path.join(workspace, "README.md"), "dirty before session\n");
  const { storePath } = await createSessionStoreDir();
  const sessionKey = "agent:main:dashboard:diff-first-write";
  const captureStarted = createDeferredCore();
  const releaseCapture = createDeferredCore();
  sessionDiffBaselineMocks.captureStarted = captureStarted.resolve;
  sessionDiffBaselineMocks.captureGate = releaseCapture.promise;
  sessionDiffBaselineMocks.useReal = true;

  const { ensureSessionDiffBaseline } = await import("../sessions/session-diff-baseline.js");
  let firstTurn: Promise<void> | undefined;
  const chatSend = vi.spyOn(chatSendOwner, "handleDirectExternalChatSend");
  chatSend.mockImplementation(async ({ respond }) => {
    respond(true, { runId: "diff-first-write-run", status: "started" });
    firstTurn = (async () => {
      const entry = loadSessionEntry({ agentId: "main", sessionKey, storePath });
      if (!entry) {
        throw new Error("expected the precreated session entry");
      }
      await ensureSessionDiffBaseline({
        agentId: "main",
        cwd: workspace,
        entry,
        isNewSession: false,
        sessionKey,
        storePath,
      });
      await fs.writeFile(path.join(workspace, "first-turn.txt"), "written by first turn\n");
    })();
  });
  const client = {
    client: {
      connect: {
        scopes: ["operator.admin", "operator.write"],
        client: {
          id: GATEWAY_CLIENT_NAMES.CONTROL_UI,
          version: "dev",
          platform: "web",
          mode: GATEWAY_CLIENT_MODES.WEBCHAT,
        },
      },
    } as never,
  };

  try {
    const created = await createSession(
      { cwd: workspace, key: sessionKey, message: "write a file" },
      client,
    );
    expect(created).toMatchObject({
      ok: true,
      payload: { runStarted: true, sessionId: expect.any(String) },
    });
    expect(created.payload).not.toHaveProperty("entry.sessionDiffBaselineCapture");
    await captureStarted.promise;
    await expect(fs.stat(path.join(workspace, "first-turn.txt"))).rejects.toThrow();

    releaseCapture.resolve();
    await firstTurn;
    const diff = await directSessionReq<{ files?: Array<{ path: string }> }>(
      "sessions.diff",
      { sessionKey },
      client,
    );
    expect(diff.ok, JSON.stringify(diff.error)).toBe(true);
    expect(diff.payload?.files?.map((file) => file.path)).toEqual(["first-turn.txt"]);
  } finally {
    releaseCapture.resolve();
    await firstTurn?.catch(() => undefined);
    sessionDiffBaselineMocks.captureGate = undefined;
    sessionDiffBaselineMocks.captureStarted = undefined;
    sessionDiffBaselineMocks.useReal = false;
    chatSend.mockRestore();
  }
});

test("sessions.create rolls back failed provisioning before a same-key creator proceeds", async () => {
  const workspace = await createWorkspace("openclaw-session-worktree-rollback-");
  testState.agentConfig = { workspace };
  testState.sessionConfig = { sharing: { drafts: true } };
  const { storePath } = await createSessionStoreDir();
  const key = "agent:main:dashboard:worktree-rollback";
  const cfg = loadGatewayTestConfig();
  const options = { ...adminOptions, context: { getRuntimeConfig: () => cfg } };
  const create = captureMethodCall("createWithOutcome")(ManagedWorktreeService.prototype);
  const preparation = vi
    .spyOn(ManagedWorktreeService.prototype, "createWithOutcome")
    .mockImplementationOnce(async function (this: ManagedWorktreeService, params) {
      const result = await create(this, params);
      cfg.session = { ...cfg.session, sharing: { drafts: false } };
      return result;
    });
  const originalRollback = captureMethodCall("rollbackPreparation")(
    ManagedWorktreeService.prototype,
  );
  let failedWorktreeId: string | undefined;
  let successorWorktreeId: string | undefined;
  const { promise: rollbackGate, resolve: releaseRollback } = createDeferredCore();
  const { promise: rollbackStarted, resolve: markRollbackStarted } = createDeferredCore();
  const rollbackSpy = vi
    .spyOn(ManagedWorktreeService.prototype, "rollbackPreparation")
    .mockImplementation(async function (this: ManagedWorktreeService, record, withRollback) {
      failedWorktreeId = record.id;
      markRollbackStarted();
      expect(isSessionMutationActive(storePath, [key])).toBe(true);
      await rollbackGate;
      await originalRollback(this, record, withRollback);
    });
  try {
    const failedPromise = createSession({ key, visibility: "draft", worktree: true }, options);
    await Promise.race([
      rollbackStarted,
      failedPromise.then((result) => {
        throw new Error(`Creation returned before rollback started: ${JSON.stringify(result)}`);
      }),
    ]);
    let successorSettled = false;
    const successorPromise = createSession({ key, worktree: true }, options).then((result) => {
      successorSettled = true;
      return result;
    });
    await Promise.resolve();
    expect(successorSettled).toBe(false);

    releaseRollback();
    const [failed, successor] = await Promise.all([failedPromise, successorPromise]);
    expect(failed).toMatchObject({
      ok: false,
      error: {
        code: "INVALID_REQUEST",
        message: expect.stringContaining("session visibility is disabled: draft"),
        details: { code: "SESSION_VISIBILITY_DISABLED", visibility: "draft" },
      },
    });
    expect(failedWorktreeId).toBeTruthy();
    expect(getRegistryWorktree(process.env, failedWorktreeId!)).toMatchObject({
      removedAt: expect.any(Number),
    });
    expect(successor.ok).toBe(true);
    const successorWorktree = successor.payload!.worktree!;
    successorWorktreeId = successorWorktree.id;
    expect(successorWorktree.id).not.toBe(failedWorktreeId);
    await fs.access(successorWorktree.path);
    expect(loadSessionEntry({ sessionKey: key, storePath })?.worktree).toEqual({
      id: successorWorktree.id,
      branch: successorWorktree.branch,
      repoRoot: workspace,
      canonicalWorkspaceDir: workspace,
    });

    const adoptedFailure = await createSession(
      { key, visibility: "draft", worktree: true },
      options,
    );
    expect(adoptedFailure).toMatchObject({
      ok: false,
      error: { message: "sessions.create visibility requires a new session" },
    });
    expect(rollbackSpy.mock.calls.some(([record]) => record.id === successorWorktree.id)).toBe(
      false,
    );
    expect(getRegistryWorktree(process.env, successorWorktree.id)?.removedAt).toBeUndefined();
  } finally {
    releaseRollback();
    rollbackSpy.mockRestore();
    preparation.mockRestore();
    await removeLiveWorktree(successorWorktreeId);
    await disposeSessionReadContexts();
    testState.agentConfig = undefined;
    testState.sessionConfig = undefined;
  }
});

test.each([
  { source: "repository", change: "restore" },
  { source: "repository", change: "remove" },
  { source: "empty", change: "restore" },
  { source: "empty", change: "remove" },
] as const)(
  "sessions.create rolls back only its own allocation after concurrent $source worktree $change",
  async ({ source, change }) => {
    const root = tempDirs.make("openclaw-session-worktree-allocation-outcome-");
    const workspace = await copyGitWorkspace(gitWorkspaceTemplate, root);
    const disk = fsSync.statfsSync(root);
    const diskSpace = vi.spyOn(fsSync, "statfsSync").mockReturnValue({
      type: disk.type,
      files: disk.files,
      frsize: disk.frsize,
      ffree: disk.ffree,
      bsize: 4096,
      blocks: 1024 ** 4 / 4096,
      bavail: (100 * 1024 ** 3) / 4096,
      bfree: (100 * 1024 ** 3) / 4096,
    });
    const key = "agent:main:dashboard:worktree-allocation-outcome";
    const owner = { ownerKind: "session" as const, ownerId: key, name: "allocation-outcome" };
    const { storePath } = await createSessionStoreDir();
    testState.agentConfig = { workspace };
    testState.sessionConfig = { sharing: { drafts: true } };
    const cfg = loadGatewayTestConfig();
    (await getGatewayConfigModule()).setRuntimeConfigSnapshot(cfg);
    const worktree =
      source === "empty"
        ? await managedWorktrees.createEmpty(owner)
        : await managedWorktrees.create({ ...owner, repoRoot: workspace });
    await fs.writeFile(path.join(worktree.path, "draft.txt"), "Keep the restored checkout.\n");
    if (change === "restore") {
      await managedWorktrees.remove({ id: worktree.id, reason: "manual-delete" });
    }
    const entered = createDeferredCore();
    const proceed = createDeferredCore();
    const beforeAllocation = async () => {
      entered.resolve();
      await proceed.promise;
    };
    const create = captureMethodCall("createWithOutcome")(ManagedWorktreeService.prototype);
    const createEmpty = captureMethodCall("createEmptyWithOutcome")(
      ManagedWorktreeService.prototype,
    );
    const createSpy = vi
      .spyOn(ManagedWorktreeService.prototype, "createWithOutcome")
      .mockImplementationOnce(async function (this: ManagedWorktreeService, params) {
        await beforeAllocation();
        return await create(this, params);
      });
    const createEmptySpy = vi
      .spyOn(ManagedWorktreeService.prototype, "createEmptyWithOutcome")
      .mockImplementationOnce(async function (this: ManagedWorktreeService, params) {
        await beforeAllocation();
        return await createEmpty(this, params);
      });
    const client = soloClient();
    client.connect.scopes = ["operator.admin"];
    const creation = createSession(
      {
        key,
        visibility: "draft",
        worktree: true,
        worktreeName: owner.name,
        ...(source === "empty" ? { worktreeSource: "empty" } : {}),
      },
      { client, context: { getRuntimeConfig: () => cfg } },
    );
    try {
      await Promise.race([
        entered.promise,
        creation.then((result) => {
          throw new Error(`Creation returned before allocation: ${JSON.stringify(result)}`);
        }),
      ]);
      if (change === "restore") {
        await managedWorktrees.restore({ id: worktree.id });
      } else {
        await managedWorktrees.remove({ id: worktree.id, reason: "manual-delete" });
      }
      cfg.session = { ...cfg.session, sharing: { drafts: false } };
      proceed.resolve();
      await expect(creation).resolves.toMatchObject({
        ok: false,
        error: {
          code: "INVALID_REQUEST",
          message: expect.stringContaining("session visibility is disabled: draft"),
        },
      });
      expect(loadSessionEntry({ sessionKey: key, storePath })).toBeUndefined();
      const record = getRegistryWorktree(process.env, worktree.id);
      if (change === "restore") {
        expect(record?.removedAt).toBeUndefined();
        await expect(fs.readFile(path.join(worktree.path, "draft.txt"), "utf8")).resolves.toBe(
          "Keep the restored checkout.\n",
        );
      } else {
        expect(record?.removedAt).toEqual(expect.any(Number));
        await expect(fs.stat(worktree.path)).rejects.toMatchObject({ code: "ENOENT" });
        expect(
          (await git(worktree.repoRoot, "show", `${record!.snapshotRef}:draft.txt`)).stdout,
        ).toBe("Keep the restored checkout.\n");
      }
    } finally {
      proceed.resolve();
      await Promise.allSettled([creation]);
      createSpy.mockRestore();
      createEmptySpy.mockRestore();
      await removeLiveWorktree(worktree.id);
      diskSpace.mockRestore();
      await disposeSessionReadContexts();
      testState.agentConfig = undefined;
      testState.sessionConfig = undefined;
    }
  },
);

test("sessions.create preserves pending worktree intent when initial-turn admission fails", async () => {
  const workspace = await createWorkspace("openclaw-session-worktree-post-commit-failure-");
  testState.agentConfig = { workspace };
  const { storePath } = await createSessionStoreDir();
  const key = "agent:main:dashboard:post-commit-worktree";
  try {
    const created = await createSession({
      key,
      message: "reject this initial input\u0000",
      worktree: true,
      worktreeName: "post-commit-worktree",
    });
    expect(created).toMatchObject({
      ok: true,
      payload: {
        key,
        runError: {
          code: "INVALID_REQUEST",
          message: "message must not contain null bytes",
        },
        runStarted: false,
        sessionId: expect.any(String),
      },
    });

    expect(loadSessionEntry({ sessionKey: key, storePath })).toMatchObject({
      sessionId: expect.any(String),
      pendingWorktree: { name: "post-commit-worktree", workspace },
    });
    expect(findLiveRegistryWorktreeByOwner(process.env, "session", key)).toBeUndefined();
  } finally {
    await disposeSessionReadContexts();
    testState.agentConfig = undefined;
  }
});
