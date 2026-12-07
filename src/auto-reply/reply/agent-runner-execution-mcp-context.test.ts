import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import type { SessionMcpRuntime } from "../../agents/agent-bundle-mcp-types.js";
import {
  getMcpAppModelContext,
  updateMcpAppModelContext,
} from "../../agents/mcp-app-model-context.js";
import { fetchMcpAppView, getMcpAppViewLease } from "../../agents/mcp-ui-resource.js";
import { testing as viewTesting } from "../../agents/mcp-ui-resource.test-support.js";
import { buildCurrentInboundPrompt } from "../../agents/run-shared/run/runtime-context-prompt.js";
import {
  createFollowupRun,
  createMinimalRunAgentTurnParams,
  getRawExecuteAgentTurnForTest,
  runFallbackCandidate,
  setupAgentRunnerExecutionTestState,
  type EmbeddedAgentParams,
  type FallbackRunnerParams,
} from "./agent-runner-execution.test-support.js";

const state = await setupAgentRunnerExecutionTestState();
beforeEach(() => viewTesting.clearViewStore());
afterEach(() => viewTesting.clearViewStore());
const image = {
  type: "image" as const,
  mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRz0AAAAASUVORK5CYII=",
};
const authority = (profileId: string) =>
  createTestOperatorAuthority({
    profileId,
    scopes: ["operator.read", "operator.write"],
  });
async function pendingView(text: string, requesterId?: string, agentId = "main", images = false) {
  const runtime = { sessionId: "session" } as SessionMcpRuntime;
  const view = await prepareView(runtime, requesterId, agentId);
  updateMcpAppModelContext(runtime, view, {
    content: [{ type: "text", text }, ...(images ? [image] : [])],
  });
  return { runtime, view };
}
async function prepareView(runtime: SessionMcpRuntime, requesterId?: string, agentId = "main") {
  Object.assign(runtime, {
    sessionKey: "main",
    mcpAppsEnabled: true,
    readResource: async () => ({
      contents: [
        { uri: "ui://demo/app", mimeType: "text/html;profile=mcp-app", text: "<p>app</p>" },
      ],
    }),
  });
  const descriptor = await fetchMcpAppView({
    runtime,
    agentId,
    serverName: "native",
    toolName: "show",
    uiResourceUri: "ui://demo/app",
    toolInput: {},
    toolResult: { content: [] },
    allowedAppToolNames: new Set(),
    requesterId,
  });
  return getMcpAppViewLease(descriptor!.viewId, runtime)!;
}
const executeAgentTurn = await getRawExecuteAgentTurnForTest();

describe("executeAgentTurn MCP App context", () => {
  it("keeps another agent's App context isolated when bare keys and session ids coincide", async () => {
    const { runtime, view } = await pendingView(
      "foreign project selection",
      "alice",
      "research",
      true,
    );
    const params = createMinimalRunAgentTurnParams();
    params.followupRun.operatorAuthority = authority("alice");
    expect(params.followupRun.run.agentId).toBe("main");
    await executeAgentTurn(params);
    const input = state.runEmbeddedAgentMock.mock.calls[0]?.[0];
    expect(input?.images ?? []).toEqual([]);
    expect(JSON.stringify(input?.currentInboundContext ?? {})).not.toContain(
      "foreign project selection",
    );
    expect(getMcpAppModelContext(runtime, view)).not.toBeNull();
  });

  it("retains pending MCP App context in full and resumable CLI prompts until process start", async () => {
    const followupRun = createFollowupRun();
    followupRun.run.provider = "codex-cli";
    followupRun.run.model = "gpt-5.4";
    const { provider, model } = followupRun.run;
    state.isCliProviderMock.mockReturnValue(true);
    state.runWithModelFallbackMock.mockImplementationOnce((params: FallbackRunnerParams) =>
      runFallbackCandidate(params, provider, model),
    );
    const { runtime, view } = await pendingView("CLI selection");
    state.runCliAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      params.onExecutionPhase?.({ phase: "process_spawned" });
      return { payloads: [{ text: "final" }], meta: {} };
    });
    followupRun.currentInboundContext = {
      text: "Room backlog",
      resumableText: "Current room event",
    };

    await executeAgentTurn(createMinimalRunAgentTurnParams({ followupRun }));

    const cliParams = state.runCliAgentMock.mock.calls[0]?.[0];
    expect(cliParams?.prompt).toBe("fix it");
    expect(cliParams?.transcriptPrompt ?? cliParams?.prompt).toBe("fix it");
    expect(cliParams?.currentInboundContext?.text).toContain("CLI selection");
    const resumedPrompt = buildCurrentInboundPrompt({
      context: cliParams?.currentInboundContext,
      prompt: cliParams?.prompt ?? "",
      preferResumableText: true,
    });
    expect(resumedPrompt).toContain("CLI selection");
    expect(resumedPrompt).toContain("Current room event");
    expect(resumedPrompt).not.toContain("Room backlog");
    expect(followupRun.currentInboundContext.resumableText).toBe("Current room event");
    expect(getMcpAppModelContext(runtime, view)).toBeNull();
  });
});
