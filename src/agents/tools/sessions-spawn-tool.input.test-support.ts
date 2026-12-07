import assert from "node:assert/strict";
import { Value } from "typebox/value";
import { expect, it, vi, type Mock } from "vitest";
import { finalizeAgentToolAvailability } from "../agent-tool-availability.js";
import { createAgentsWaitTool } from "./agents-wait-tool.js";
import type { InProcessGatewayCaller } from "./in-process-gateway.js";
import { registerSessionsSpawnAccessProgramTests } from "./sessions-spawn-tool.access-program.test-support.js";
import type { createSessionsSpawnTool as SpawnToolFactory } from "./sessions-spawn-tool.js";

export function registerSessionsSpawnInputTests({
  createTool,
  mockGateway,
  mocks: hoisted,
}: {
  createTool: typeof SpawnToolFactory;
  mockGateway: (response: Record<string, unknown>) => InProcessGatewayCaller;
  mocks: {
    spawnSubagentDirectMock: Mock;
    spawnAcpDirectMock: Mock;
    inProcessCreationMock: Mock;
  };
}) {
  registerSessionsSpawnAccessProgramTests({
    createTool,
    mockGateway,
    mocks: hoisted,
  });

  it.each([false, true])(
    "keeps collector inputs within the declared spawn contract (placement=%s)",
    (workerPlacement) => {
      const tool = createTool({ workerPlacement });
      finalizeAgentToolAvailability([tool, createAgentsWaitTool({})]);
      expect(Value.Check(tool.parameters, { task: "ordinary child" })).toBe(true);
      expect(Value.Check(tool.parameters, { task: "collector child", collect: true })).toBe(
        !workerPlacement,
      );
    },
  );

  it.each([false, true])(
    "rejects branch-prefixed worktree names before dispatch (visible=%s)",
    async (visible) => {
      const tool = createTool();
      const input = { task: "inspect", visible, worktree: true };
      for (const worktreeName of [
        "codex/qa-telemetry-prompt-cache-20261016",
        " padded ",
        "",
        "a".repeat(65),
      ]) {
        const invalid = { ...input, worktreeName };
        expect(Value.Check(tool.parameters, invalid)).toBe(false);
        await expect(tool.execute("invalid-worktree-name", invalid)).rejects.toThrow(
          "worktree name must match [a-z0-9][a-z0-9-]{0,63}",
        );
      }
      expect(hoisted.spawnSubagentDirectMock).not.toHaveBeenCalled();
      expect(hoisted.inProcessCreationMock).not.toHaveBeenCalled();
      expect(
        Value.Check(tool.parameters, {
          ...input,
          worktreeName: "qa-telemetry-prompt-cache-20261016",
        }),
      ).toBe(true);
    },
  );

  it("gives an executable visible retry for visible-only parameters on a hidden spawn", async () => {
    const callGateway = mockGateway({
      key: "agent:main:dashboard:child",
      sessionId: "visible-child",
      runStarted: true,
      runId: "run-visible",
    });
    const tool = createTool({
      registerRun: vi.fn(),
      countActiveRuns: () => 0,
      config: { agents: { entries: { main: {} } }, tools: { swarm: true } },
      callGateway,
    });
    finalizeAgentToolAvailability([tool, createAgentsWaitTool({})]);
    const visibleArgs = {
      task: "Review the API change",
      group: "Reviews",
      projectGitUrl: "https://github.com/example/project.git",
      worktreeName: "api-review",
      worktreeBaseRef: "origin/main",
    };
    const error = await tool
      .execute("hidden-visible-options", {
        ...visibleArgs,
        completionTarget: "parent",
        cleanup: "delete",
        mode: "run",
        thread: false,
        thinking: "high",
        lightContext: true,
        attachments: [{ name: "notes.txt", content: "review notes" }],
        attachAs: { mountPath: "/inputs" },
        collect: true,
        outputSchema: { type: "object" },
        fastMode: "auto",
        groupId: "review-batch",
        streamTo: "parent",
        resumeSessionId: "prior-acp-session",
      })
      .catch((reason: unknown) => reason);
    assert(error instanceof Error, "Expected visible-only parameter rejection");
    expect(error.message).toContain("Parameters require visible=true: group, projectGitUrl");
    expect(callGateway).not.toHaveBeenCalled();
    expect(hoisted.spawnSubagentDirectMock).not.toHaveBeenCalled();
    const match = /Corrected visible call: sessions_spawn\((.*)\)$/.exec(error.message);
    assert(match?.[1], "Expected an exact corrected sessions_spawn call");
    const corrected: unknown = JSON.parse(match[1]);
    expect(corrected).toEqual({
      ...visibleArgs,
      worktree: true,
      runtime: "subagent",
      visible: true,
    });

    const result = await tool.execute("corrected-visible", corrected);

    expect(result.details).toMatchObject({ status: "accepted", runId: "run-visible" });
    expect(callGateway).toHaveBeenCalledOnce();
  });
}
