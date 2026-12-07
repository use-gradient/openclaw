import { expect, it, type Mock } from "vitest";
import { mergeAcceptedSessionSpawnsForRun } from "../accepted-session-spawn.js";
import { createOperationalRunInstanceRef } from "../admitted-run-context.js";
import { withGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import type { createSessionsSpawnTool as SpawnToolFactory } from "./sessions-spawn-tool.js";

export function registerSessionsSpawnCompletionTests(setup: {
  createTool: typeof SpawnToolFactory;
  mocks: { spawnSubagentDirectMock: Mock; spawnAcpDirectMock: Mock };
  mockCallArg: (...args: [unknown, number, number, string]) => Record<string, unknown>;
}) {
  it("retains committed child acceptance when the caller loses its result", async () => {
    const child = {
      childSessionKey: "agent:main:subagent:child",
      runId: "child-run",
      expectsCompletionMessage: true,
    };
    setup.mocks.spawnSubagentDirectMock.mockResolvedValueOnce({
      status: "accepted",
      context: "isolated",
      ...child,
    });
    const instance = createOperationalRunInstanceRef("spawn-parent");
    await expect(
      withGatewayToolCallerIdentity(
        { agentId: "main", sessionKey: "agent:main:main", operationalRunInstance: instance },
        async () => {
          const tool = setup.createTool({ agentSessionKey: "agent:main:main" });
          await tool.execute("spawn-before-failure", { task: "finish the work" });
          throw new Error("provider transport failed after acceptance");
        },
      ),
    ).rejects.toThrow("provider transport failed");
    expect(mergeAcceptedSessionSpawnsForRun(instance)).toEqual([child]);
    expect(
      mergeAcceptedSessionSpawnsForRun(createOperationalRunInstanceRef("spawn-parent")),
    ).toEqual([]);
  });
}
