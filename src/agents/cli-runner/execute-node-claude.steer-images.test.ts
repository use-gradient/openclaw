/** Tests images sent into a running Claude turn on a paired node. */
import fs from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as nodeRuntime from "../../gateway/node-agent-cli-runtime.js";
import * as skillRuntime from "../../gateway/node-claude-skill-runtime.js";
import { NODE_CLAUDE_STEER_CAPABILITY } from "../../infra/node-claude-skill-protocol.js";
import type { ReplyBackendHandle } from "../../sessions/session-controller.contracts.js";
import { resolveReplyBackendQueueMessageMismatch } from "../../sessions/session-controller.message-injection-failure.js";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import { executeNodeClaudeRun } from "./execute-node-claude.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const image = { type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function startSteerableNodeRun(sharedWorkspace: boolean) {
  vi.stubEnv("OPENCLAW_NODE_SHARED_WORKSPACE", sharedWorkspace ? "1" : "");
  const workspaceDir = tempDirs.make("openclaw-node-steer-images-");
  const context = buildPreparedCliRunContext({
    model: "claude-opus-4-8",
    workspaceDir,
    backend: { imageArg: "@" },
    sessionEntry: { sessionId: "s1", updatedAt: 1, execHost: "node", execNode: "node-a" },
  });
  let handle: ReplyBackendHandle | undefined;
  context.params.replyOperation = {
    attachBackend: (next: ReplyBackendHandle) => {
      handle = next;
    },
    detachBackend: () => {},
  } as never;
  vi.spyOn(skillRuntime, "prepareNodeClaudeSkillRuntime").mockResolvedValue({
    node: { caps: [NODE_CLAUDE_STEER_CAPABILITY] },
    signal: new AbortController().signal,
    assertCurrent: () => {},
    close: async () => {},
  } as never);
  const sent: string[] = [];
  const ready = createDeferred();
  const finish = createDeferred();
  vi.spyOn(nodeRuntime, "invokeNodeClaudeCliRun").mockImplementation(async (params) => {
    params.onInputReady?.(async (text) => {
      sent.push(text);
      return true;
    });
    ready.resolve();
    await finish.promise;
    return {
      ok: true,
      payloadJSON: JSON.stringify({ exitCode: 0, stderrTail: "", truncated: false }),
    } as never;
  });
  const run = executeNodeClaudeRun({
    context,
    nodePlacement: { nodeId: "node-a" },
    executionArgs: [],
    stdinPayload: "",
    noOutputTimeoutMs: 60_000,
    consumeStdout: () => {},
    consumeStderr: () => {},
  });
  await ready.promise;
  if (!handle) {
    throw new Error("expected the node run to attach a reply backend");
  }
  return {
    handle,
    sent,
    workspaceDir,
    stop: async () => {
      finish.resolve();
      await run;
    },
  };
}

it("takes an image steer when the node shares the Gateway workspace", async () => {
  const run = await startSteerableNodeRun(true);
  try {
    expect(
      resolveReplyBackendQueueMessageMismatch(run.handle, { images: [image] }),
    ).toBeUndefined();
    await run.handle.messageInjectionV2?.queueMessage(
      "look at this",
      { images: [image] },
      () => {},
      "run",
    );
    expect(run.sent).toHaveLength(1);
    const [text, imageLine] = run.sent[0]?.split("\n\n") ?? [];
    expect(text).toBe("look at this");
    expect(imageLine?.startsWith(`@${run.workspaceDir}/.openclaw-cli-images/`)).toBe(true);
    await expect(fs.readFile(imageLine?.slice(1) ?? "", "base64")).resolves.toBe(image.data);
  } finally {
    await run.stop();
  }
});

it("still refuses image steers when the node has its own workspace", async () => {
  const run = await startSteerableNodeRun(false);
  try {
    expect(resolveReplyBackendQueueMessageMismatch(run.handle, { images: [image] })).toBe(
      "image_input_unsupported",
    );
  } finally {
    await run.stop();
  }
});
