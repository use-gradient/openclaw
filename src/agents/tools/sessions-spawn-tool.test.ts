import "./sessions-spawn-tool.mocks.test-support.js";
import path from "node:path";
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { GatewayClientRequestError } from "../../gateway/client.js";
import { withTestDir } from "../../test-helpers/temp-dir.js";
import {
  drainSessionStateForTest,
  useSessionStoreTempDirs,
} from "../../test-utils/session-state-cleanup.js";
import { finalizeAgentToolAvailability } from "../agent-tool-availability.js";
import { readParentExecutionIdentity } from "../subagents/spawn/execution-identity-spawn-context.js";
import {
  expectRegisteredSubagentRun,
  supportedSpawnModelChoice,
  withSpawnTestModel,
} from "../subagents/spawn/subagent-spawn.test-helpers.js";
import {
  SWARM_CODE_MODE_IDEMPOTENCY_KEY,
  SWARM_CODE_MODE_REQUEST_FINGERPRINT,
} from "../subagents/swarm/swarm-code-mode.js";
import { createAgentsWaitTool } from "./agents-wait-tool.js";
import { callInProcessGatewayTool } from "./in-process-gateway.js";
import { registerSessionsSpawnCompletionTests } from "./sessions-spawn-tool.completion.test-support.js";
import { captureSessionDecisionWork } from "./sessions-spawn-tool.decision.test-support.js";
import { registerSessionsSpawnInputTests } from "./sessions-spawn-tool.input.test-support.js";
import { registerSessionsSpawnVisibleCleanupTests } from "./sessions-spawn-tool.visible-cleanup.test-support.js";
import { registerSessionsSpawnVisibleDepthTests } from "./sessions-spawn-tool.visible-depth.test-support.js";

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-visible-spawn-");

const { hoisted } = await import("./sessions-spawn-tool.mocks.test-support.js");

let createSessionsSpawnTool: typeof import("./sessions-spawn-tool.js").createSessionsSpawnTool;
type SpawnOptions = NonNullable<Parameters<typeof createSessionsSpawnTool>[0]>;

describe("sessions_spawn tool", () => {
  beforeAll(async () => {
    ({ createSessionsSpawnTool } = await import("./sessions-spawn-tool.js"));
  });

  beforeEach(() => {
    setRuntimeConfigSnapshot({});
    hoisted.prepareModelChoiceMock.mockReset().mockImplementation(supportedSpawnModelChoice);
    hoisted.spawnSubagentDirectMock.mockReset().mockResolvedValue({
      status: "accepted",
      context: "isolated",
      childSessionKey: "agent:main:subagent:1",
      runId: "run-subagent",
    });
    hoisted.spawnAcpDirectMock.mockReset().mockResolvedValue({
      status: "accepted",
      childSessionKey: "agent:codex:acp:1",
      runId: "run-acp",
    });
    hoisted.registerSubagentRunMock.mockReset();
    hoisted.inProcessCreationMock.mockReset();
    hoisted.runSubagentProgressMock.mockClear();
  });

  afterEach(async () => {
    await drainSessionStateForTest();
    clearRuntimeConfigSnapshot();
  });

  const requireRecord = createRequireRecord("record", "expected-label");

  function mockCallArg(mock: unknown, callIndex: number, argIndex: number, label: string) {
    const calls = (mock as { mock?: { calls?: unknown[][] } }).mock?.calls;
    return requireRecord(calls?.[callIndex]?.[argIndex], `${label} argument ${argIndex}`);
  }

  const visibleCreated = {
    key: "agent:main:dashboard:child",
    sessionId: "visible-child",
    runStarted: true,
    runId: "run-visible",
  };

  function mockGateway(response?: Record<string, unknown>) {
    const gateway = { call: callInProcessGatewayTool };
    const mock = vi.spyOn(gateway, "call");
    if (response) {
      mock.mockResolvedValue(response);
    } else {
      mock.mockRejectedValue(new Error("Unexpected Gateway call"));
    }
    return gateway.call;
  }

  const makeTool = (options: SpawnOptions = {}) =>
    createTool({ agentSessionKey: "agent:main:main", ...options });

  function createTool(options: SpawnOptions = {}) {
    const config = withSpawnTestModel(options.config);
    setRuntimeConfigSnapshot(config);
    return createSessionsSpawnTool({ ...options, config });
  }

  const makeVisibleTool = (options: SpawnOptions = {}) =>
    makeTool({
      config: { agents: { entries: { main: {} } } },
      registerRun: vi.fn(),
      countActiveRuns: () => 0,
      ...options,
    });

  registerSessionsSpawnCompletionTests({
    createTool,
    mocks: hoisted,
    mockCallArg,
  });

  registerSessionsSpawnInputTests({
    createTool: makeTool,
    mockGateway,
    mocks: hoisted,
  });

  it("reuses equivalent spawn schemas while retaining each attempt's execution context", async () => {
    const first = makeTool({
      requesterRunId: "first-run",
      config: { tools: { swarm: false } },
    });
    const second = makeTool({
      requesterRunId: "second-run",
      config: { tools: { swarm: { enabled: false, maxConcurrent: 8 } } },
    });

    expect(second.parameters).toBe(first.parameters);
    expect(second.execute).not.toBe(first.execute);
    await first.execute("first", { task: "inspect first" });
    await second.execute("second", { task: "inspect second" });
    expect(mockCallArg(hoisted.spawnSubagentDirectMock, 0, 1, "first")).toMatchObject({
      requesterRunId: "first-run",
    });
    expect(mockCallArg(hoisted.spawnSubagentDirectMock, 1, 1, "second")).toMatchObject({
      requesterRunId: "second-run",
    });
  });

  it("hides and rejects swarm parameters while tools.swarm is disabled", async () => {
    const tool = makeTool({
      config: { tools: { swarm: false } },
    });
    const schema = tool.parameters as { properties?: Record<string, unknown> };

    expect(schema.properties?.collect).toBeUndefined();
    expect(schema.properties?.outputSchema).toBeUndefined();
    expect(schema.properties?.fastMode).toBeUndefined();
    expect(schema.properties?.groupId).toBeUndefined();
    await expect(tool.execute("disabled", { task: "collect", collect: true })).rejects.toThrow(
      "tools.swarm.enabled=true",
    );
    expect(hoisted.spawnSubagentDirectMock).not.toHaveBeenCalled();
  });

  it("requires collector children to delegate only through collect mode", async () => {
    const tool = makeTool({
      agentSessionKey: "agent:worker:subagent:collector",
      swarmCollector: true,
      config: { tools: { swarm: true } },
    });

    finalizeAgentToolAvailability([tool, createAgentsWaitTool({})]);
    await expect(tool.execute("normal-child", { task: "ask for approval" })).rejects.toThrow(
      "requires collect=true",
    );
    const { work } = await captureSessionDecisionWork(
      async () => await tool.execute("collector-child", { task: "collect safely", collect: true }),
    );

    expect(hoisted.spawnSubagentDirectMock).toHaveBeenCalledOnce();
    expect(hoisted.spawnSubagentDirectMock).toHaveBeenCalledWith(
      expect.objectContaining({ collect: true }),
      expect.any(Object),
    );
    expect(work[0]?.receipt).toMatchObject({
      action: { family: "session", operation: "create" },
      decision: { outcome: "allowed", reasonCode: "session_create_committed" },
      enforcement: { coverageState: "attribution-only" },
    });
  });

  it("forwards collector parameters, identity, and host-only replay metadata", async () => {
    const tool = makeTool({ requesterRunId: "parent-run" });
    finalizeAgentToolAvailability([tool, createAgentsWaitTool({})]);
    const input: Record<PropertyKey, unknown> = {
      task: "collect",
      collect: true,
      outputSchema: { type: "object", required: ["answer"] },
      fastMode: "auto",
      groupId: "swarm:custom",
    };
    Object.defineProperty(input, SWARM_CODE_MODE_IDEMPOTENCY_KEY, { value: "cm-restart:bridge:1" });
    Object.defineProperty(input, SWARM_CODE_MODE_REQUEST_FINGERPRINT, { value: "sha256:request" });
    await tool.execute("collector", input);
    expect(hoisted.spawnSubagentDirectMock).toHaveBeenCalledWith(
      expect.objectContaining({
        collect: true,
        outputSchema: { type: "object", required: ["answer"] },
        fastMode: "auto",
        groupId: "swarm:custom",
        expectsCompletionMessage: false,
        completionTarget: undefined,
        swarmLaunchReplayKey: "cm-restart:bridge:1",
        swarmLaunchRequestFingerprint: "sha256:request",
      }),
      expect.objectContaining({ requesterRunId: "parent-run" }),
    );
  });

  it("creates a visible worktree fork and registers its current completion destination", async () => {
    const dir = sessionDirs.make();
    const childIdentity = {
      sessionId: "visible-child",
      lifecycleRevision: "visible-child-revision",
    };
    const callGateway = mockGateway({
      ...visibleCreated,
      sessionId: childIdentity.sessionId,
      entry: { lifecycleRevision: childIdentity.lifecycleRevision },
    });
    const registerRun = vi.fn();
    const tool = makeVisibleTool({
      requesterTurnRunId: "run-requester-visible-worktree",
      agentChannel: "slack",
      agentTo: "channel:C-stale",
      agentThreadId: "stale-thread",
      currentMessagingTarget: "channel:C-current",
      currentChannelId: "C-native",
      currentThreadTs: "current-thread",
      config: {
        session: { store: path.join(dir, "sessions.json") },
        agents: { defaults: { subagents: { model: "openai/gpt-5.4", runTimeoutSeconds: 120 } } },
      },
      callGateway,
      registerRun,
    });
    const worktree = {
      cwd: dir,
      worktree: true,
      worktreeName: "issue-review",
      worktreeBaseRef: "main",
    };
    const { result, work } = await captureSessionDecisionWork(() =>
      tool.execute("visible", {
        ...worktree,
        task: "inspect issue",
        label: "Issue review",
        group: "Beta feedback",
        model: "anthropic/claude-sonnet-4-6",
        context: "fork",
        visible: true,
        cleanup: "delete",
      }),
    );
    expect(result.details).toMatchObject({
      status: "accepted",
      childSessionKey: visibleCreated.key,
      runId: "run-visible",
      cleanup: "keep",
    });
    expect(callGateway).toHaveBeenCalledWith("sessions.create", {
      ...worktree,
      agentId: "main",
      label: "Issue review",
      category: "Beta feedback",
      model: "anthropic/claude-sonnet-4-6",
      task: expect.stringContaining("inspect issue"),
      timeoutMs: 120000,
      parentSessionKey: "agent:main:main",
      spawnDepth: 1,
      fork: true,
    });
    expectRegisteredSubagentRun(registerRun, {
      runId: "run-visible",
      requesterTurnRunId: "run-requester-visible-worktree",
      childSessionKey: visibleCreated.key,
      childAgentId: "main",
      sessionEntry: childIdentity,
      requesterSessionKey: "agent:main:main",
      requesterOrigin: { channel: "slack", to: "channel:C-current", threadId: "current-thread" },
      cleanup: "keep",
      runTimeoutSeconds: 120,
      expectsCompletionMessage: true,
      spawnMode: "run",
    });
    expect(hoisted.spawnSubagentDirectMock).not.toHaveBeenCalled();
    expect(work).toHaveLength(1);
    expect(work[0]).toMatchObject({
      receipt: {
        action: { family: "session", operation: "fork" },
        decision: { outcome: "allowed", reasonCode: "session_fork_committed" },
        enforcement: { coverageState: "attribution-only" },
      },
      refs: { target: { namespace: "session", value: '["main","agent:main:dashboard:child"]' } },
    });
  });

  it.each(["external", "allowed", "unstructured"] as const)(
    "only translates a structured admin denial for an external cwd: %s",
    async (scenario) => {
      await withTestDir({ prefix: "openclaw-visible-cwd-" }, async (workspace) => {
        const cwd = scenario === "allowed" ? workspace : path.dirname(workspace);
        const error =
          scenario === "unstructured"
            ? new Error("missing scope: operator.admin")
            : new GatewayClientRequestError({
                code: "FORBIDDEN",
                message: "permission denied",
                details: {
                  code: "MISSING_SCOPE",
                  missingScope: "operator.admin",
                  requiredScopes: ["operator.admin"],
                },
              });
        const callGateway = mockGateway();
        vi.mocked(callGateway).mockRejectedValue(error);
        const tool = makeVisibleTool({
          callGateway,
          config: { agents: { entries: { main: { workspace } } } },
        });
        const result = tool.execute("visible-cwd", {
          task: "inspect",
          cwd,
          visible: true,
          worktree: true,
        });
        if (scenario === "external") {
          expect((await result).details).toMatchObject({
            status: "forbidden",
            error: `Visible session cwd "${cwd}" is outside configured agent workspaces and requires operator.admin. Omit cwd to use the target agent workspace, or select a registered project with projectId or a GitHub repository with projectGitUrl. Do not substitute the synchronous \`openclaw agent\` CLI for a persistent visible session.`,
          });
        } else {
          await expect(result).rejects.toBe(error);
        }
        expect(callGateway).toHaveBeenCalledOnce();
      });
    },
  );

  it("rejects a visible spawn before creation when the exact parent incarnation changed", async () => {
    const dir = sessionDirs.make();
    const storePath = path.join(dir, "sessions.json");
    const parentSessionKey = "agent:main:main";
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: parentSessionKey, storePath },
      { sessionId: "replacement-parent", updatedAt: 2 },
    );
    const callGateway = mockGateway();
    const tool = makeVisibleTool({
      agentSessionKey: parentSessionKey,
      expectedParentSessionId: "original-parent",
      config: {
        session: { store: storePath },
        agents: { entries: { main: {} } },
      },
      callGateway,
    });

    await expect(
      tool.execute("visible-stale-parent", { task: "inspect", visible: true }),
    ).rejects.toThrow(`Session "${parentSessionKey}" changed after access was granted.`);
    expect(callGateway).not.toHaveBeenCalled();
  });

  it("allows an explicit zero visible timeout to disable the configured default", async () => {
    const callGateway = mockGateway(visibleCreated);
    const registerRun = vi.fn();
    const tool = makeVisibleTool({
      callGateway,
      registerRun,
      config: {
        agents: { defaults: { timeoutSeconds: 180, subagents: { runTimeoutSeconds: 120 } } },
      },
    });
    const result = await tool.execute("visible-timeout", {
      task: "inspect issue",
      visible: true,
      runTimeoutSeconds: 0,
    });
    expect(result.details).toMatchObject({ status: "accepted", runId: "run-visible" });
    expect(callGateway).toHaveBeenCalledWith(
      "sessions.create",
      expect.objectContaining({ timeoutMs: 0 }),
    );
    expectRegisteredSubagentRun(registerRun, { runId: "run-visible", runTimeoutSeconds: 0 });
  });

  it.each([
    {
      target: "reviewer",
      configuredModel: undefined,
      requesterModel: { provider: "openai", model: "gpt-5.6-sol" },
      expectedModel: "anthropic/claude-sonnet-4-6",
      inherits: false,
    },
    {
      target: "main",
      configuredModel: "openai/gpt-5.6-luna@preferred",
      requesterModel: { provider: "openai", model: "gpt-5.6-sol" },
      expectedModel: "openai/gpt-5.6-luna@preferred",
      inherits: false,
    },
    {
      target: "main",
      configuredModel: undefined,
      requesterModel: { provider: "custom", model: "custom/model" },
      expectedModel: "custom/custom/model",
      inherits: true,
    },
  ])(
    "selects $expectedModel for visible $target work",
    async ({ target, configuredModel, requesterModel, expectedModel, inherits }) => {
      const callGateway = hoisted.inProcessCreationMock.mockResolvedValue({
        ...visibleCreated,
        key: `agent:${target}:dashboard:child`,
      });
      const tool = makeVisibleTool({
        requesterModel,
        config: {
          agents: {
            defaults: { subagents: { allowAgents: ["main", "reviewer"] } },
            entries: {
              main: { subagents: { model: configuredModel } },
              reviewer: { subagents: { model: "anthropic/claude-sonnet-4-6" } },
            },
          },
        },
      });
      const result = await tool.execute("visible-model", {
        task: "review patch",
        agentId: target,
        visible: true,
        group: " \t\n ",
        mode: "run",
        attachments: [],
        attachAs: { mountPath: " \t\n " },
      });
      expect(result.details).toMatchObject({ status: "accepted" });
      expect(callGateway).toHaveBeenCalledWith(
        "sessions.create",
        expect.objectContaining({
          agentId: target,
          model: expectedModel,
          parentSessionKey: "agent:main:main",
          spawnDepth: 1,
        }),
        expect.objectContaining({
          via: "spawn",
          requesterSessionKey: "agent:main:main",
          spawnModelAutoSelection: { model: expectedModel, hasFallbackOrigin: true },
        }),
        undefined,
      );
      expect(mockCallArg(callGateway, 0, 1, "sessions.create")).not.toHaveProperty("fork");
      expect(mockCallArg(callGateway, 0, 1, "sessions.create")).not.toHaveProperty("category");
      const creation = mockCallArg(callGateway, 0, 2, "sessions.create");
      if (inherits) {
        expect(creation).toMatchObject({ resolvedModel: requesterModel });
      } else {
        expect(creation).not.toHaveProperty("resolvedModel");
      }
    },
  );

  it("rejects cross-agent visible transcript forks", async () => {
    const callGateway = mockGateway();
    const tool = makeVisibleTool({
      config: {
        agents: {
          defaults: { subagents: { allowAgents: ["reviewer"] } },
          entries: { main: {}, reviewer: {} },
        },
      },
      callGateway,
    });

    const result = await tool.execute("visible-cross-agent-fork", {
      task: "review patch",
      agentId: "reviewer",
      context: "fork",
      visible: true,
    });

    expect(result.details).toMatchObject({
      status: "error",
      error:
        'context="fork" currently requires the same target agent as the requester; use context="isolated" for cross-agent spawns.',
    });
    expect(callGateway).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "malformed agent ID",
      agentId: "Agent not found: reviewer",
      requireAgentId: false,
      expected: "Invalid agentId",
    },
    {
      name: "missing required agent ID",
      agentId: undefined,
      requireAgentId: true,
      expected: "sessions_spawn requires explicit agentId",
    },
  ])("keeps visible $name recovery independent of filtered tools", async (testCase) => {
    const callGateway = mockGateway();
    const tool = makeVisibleTool({
      config: {
        agents: {
          defaults: { subagents: { requireAgentId: testCase.requireAgentId } },
          entries: { main: {} },
        },
      },
      callGateway,
    });

    const result = await tool.execute("visible-invalid-agent", {
      task: "inspect issue",
      visible: true,
      ...(testCase.agentId ? { agentId: testCase.agentId } : {}),
    });

    const details = requireRecord(result.details, "visible spawn failure");
    expect(details.error).toContain(testCase.expected);
    expect(details.error).not.toContain("agents_list");
    expect(callGateway).not.toHaveBeenCalled();
  });

  it.each([false, true])("enforces sandbox workspace containment (inside=%s)", async (inside) => {
    await withTestDir({ prefix: "openclaw-visible-sandbox-cwd-" }, async (dir) => {
      const workspace = path.join(dir, "workspace");
      const cwd = inside ? path.join(workspace, "packages", "app") : path.join(dir, "outside");
      const callGateway = mockGateway();
      if (inside) {
        vi.mocked(callGateway).mockResolvedValue(visibleCreated);
      }
      const tool = makeVisibleTool({
        callGateway,
        config: {
          agents: { defaults: { sandbox: { mode: "all" } }, entries: { main: { workspace } } },
        },
      });
      const result = await tool.execute("visible-sandbox-cwd", {
        task: "inspect",
        cwd,
        visible: true,
      });
      if (inside) {
        expect(result.details).toMatchObject({
          status: "accepted",
          owner: { type: "agent", id: "main" },
        });
        expect(result.details).not.toHaveProperty("sessionUrl");
        expect(callGateway).toHaveBeenCalledWith(
          "sessions.create",
          expect.objectContaining({ cwd }),
        );
      } else {
        expect(result.details).toMatchObject({
          status: "forbidden",
          error:
            "cwd override is not supported outside the target agent workspace for sandboxed visible session runs",
        });
        expect(callGateway).not.toHaveBeenCalled();
      }
    });
  });

  it("blocks unsandboxed visible targets for a sandboxed caller runtime", async () => {
    const callGateway = mockGateway();
    const tool = makeVisibleTool({
      sandboxed: true,
      callGateway,
    });

    const result = await tool.execute("visible-sandboxed", { task: "inspect", visible: true });

    expect(result.details).toMatchObject({
      status: "forbidden",
      error: "Sandboxed sessions cannot spawn unsandboxed sessions.",
    });
    expect(callGateway).not.toHaveBeenCalled();
  });

  it.each(["inherit"] as const)(
    "admits a required parent's visible child with sandbox=%s while agent sandboxing is off",
    async (sandbox) => {
      const dir = sessionDirs.make();
      const storePath = path.join(dir, "sessions.json");
      const parentSessionKey = "agent:main:main";
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey: parentSessionKey, storePath },
        {
          sessionId: "required-parent",
          updatedAt: 1,
          createdVia: "operator",
          createdActor: { type: "human", source: "profile", id: "guest-profile" },
          sandbox: "required",
        },
      );
      hoisted.inProcessCreationMock.mockResolvedValue({
        key: "agent:main:dashboard:required-child",
        sessionId: "required-child",
        runStarted: true,
        runId: "required-visible-run",
      });
      const tool = makeVisibleTool({
        agentSessionKey: parentSessionKey,
        config: {
          session: { store: storePath },
          agents: {
            defaults: { sandbox: { mode: "off" } },
            entries: { main: { workspace: dir } },
          },
        },
      });

      const result = await tool.execute("required-visible-spawn", {
        task: "inspect the project in an isolated child",
        visible: true,
        sandbox,
      });

      expect(result.details).toMatchObject({
        status: "accepted",
        childSessionKey: "agent:main:dashboard:required-child",
      });
      expect(hoisted.inProcessCreationMock).toHaveBeenCalledWith(
        "sessions.create",
        expect.objectContaining({ parentSessionKey }),
        expect.objectContaining({ requesterSessionKey: parentSessionKey }),
        undefined,
      );
    },
  );

  it("applies the global requester's sandbox policy to visible children", async () => {
    const callGateway = mockGateway();
    const tool = makeVisibleTool({
      agentSessionKey: "global",
      requesterAgentIdOverride: "research",
      callGateway,
      config: {
        session: { scope: "global" },
        agents: {
          ownership: "explicit",
          entries: {
            research: { sandbox: { mode: "all" }, subagents: { allowAgents: ["worker"] } },
            worker: {},
          },
        },
      },
    });
    const result = await tool.execute("global-visible", {
      task: "inspect",
      visible: true,
      agentId: "worker",
    });
    expect(result.details).toMatchObject({ status: "forbidden" });
    expect(callGateway).not.toHaveBeenCalled();
  });

  it("reserves visible child capacity before session creation", async () => {
    const pending = createDeferred<typeof visibleCreated>();
    const started = createDeferred();
    const callGateway = mockGateway();
    vi.mocked(callGateway).mockImplementation(async () => {
      started.resolve();
      return await pending.promise;
    });
    const tool = makeVisibleTool({
      callGateway,
      config: { agents: { defaults: { subagents: { maxChildrenPerAgent: 1 } } } },
    });
    const first = tool.execute("first", { task: "first", visible: true });
    await started.promise;
    const second = await tool.execute("second", { task: "second", visible: true });
    expect(second.details).toMatchObject({
      status: "forbidden",
      error: expect.stringContaining("max active children"),
    });
    expect(callGateway).toHaveBeenCalledOnce();
    pending.resolve(visibleCreated);
    await expect(first).resolves.toMatchObject({ details: { status: "accepted" } });
  });

  registerSessionsSpawnVisibleCleanupTests({
    createTool,
  });

  registerSessionsSpawnVisibleDepthTests({ createTool, makeDir: () => sessionDirs.make() });

  it.each([
    ["Bad-Name", "Invalid taskName"],
    ["last", "Reserved subagent targets"],
  ])("rejects taskName %s before spawning", async (taskName, error) => {
    const result = await makeTool().execute("invalid-name", { task: "review", taskName });
    expect(result.details).toMatchObject({
      status: "error",
      error: expect.stringContaining(error),
    });
    expect(hoisted.spawnSubagentDirectMock).not.toHaveBeenCalled();
  });

  it("rejects an unsupported visible model before creation or registration", async () => {
    hoisted.prepareModelChoiceMock.mockResolvedValue({
      kind: "unavailable",
      error: "Unknown model: xai/nonexistent-native-fixture",
    });
    const callGateway = mockGateway();
    const registerRun = vi.fn();
    const result = await makeVisibleTool({ callGateway, registerRun }).execute(
      "unsupported-model",
      {
        task: "inspect",
        model: "xai/nonexistent-native-fixture",
        visible: true,
      },
    );
    expect(result.details).toMatchObject({
      status: "error",
      error: expect.stringContaining("Unknown model"),
    });
    expect(callGateway).not.toHaveBeenCalled();
    expect(registerRun).not.toHaveBeenCalled();
    expect(hoisted.prepareModelChoiceMock).toHaveBeenCalledWith(
      expect.objectContaining({ raw: "xai/nonexistent-native-fixture", source: "override" }),
    );
  });

  it.each([
    {
      actor: { type: "human", id: "profile-vito" },
      identity: undefined,
      owner: { type: "human", id: "profile-vito" },
    },
    {
      actor: { type: "agent", id: "main" },
      identity: { name: "Roboclaw" },
      owner: { type: "agent", id: "main", label: "Roboclaw" },
    },
  ])("reports the stored visible owner $owner", async ({ actor, identity, owner }) => {
    hoisted.prepareModelChoiceMock.mockResolvedValue({
      kind: "automatic",
      ref: { provider: "mock-provider", model: "primary" },
    });
    const callGateway = mockGateway({ ...visibleCreated, entry: { owner: { actor } } });
    const tool = makeVisibleTool({
      callGateway,
      config: {
        agents: {
          defaults: { model: "mock-provider/primary" },
          entries: { main: { identity } },
        },
      },
    });
    const result = await tool.execute("owned-visible", { task: "inspect", visible: true });
    expect(result.details).toMatchObject({ status: "accepted", owner });
  });
});
/* oxlint-disable max-lines -- TODO: split this grandfathered oversized file. */
