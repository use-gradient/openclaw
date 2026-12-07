import path from "node:path";
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { afterAll, expect, it, vi, type Mock } from "vitest";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import type { InProcessGatewayCaller } from "./in-process-gateway.js";
import type { createSessionsSpawnTool as SpawnToolFactory } from "./sessions-spawn-tool.js";

const requireRecord = createRequireRecord("record", "expected-label");
const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-spawn-access-");

const visibleCreated = {
  key: "agent:main:dashboard:child",
  sessionId: "visible-child",
  runStarted: true,
  runId: "run-visible",
};

export function registerSessionsSpawnAccessProgramTests({
  createTool,
  mockGateway,
}: {
  createTool: typeof SpawnToolFactory;
  mockGateway: (response: Record<string, unknown>) => InProcessGatewayCaller;
  mocks: { spawnSubagentDirectMock: Mock; spawnAcpDirectMock: Mock };
}) {
  const makeVisibleTool = (options: Parameters<typeof SpawnToolFactory>[0] = {}) =>
    createTool({
      config: { agents: { entries: { main: {} } } },
      registerRun: vi.fn(),
      countActiveRuns: () => 0,
      ...options,
    });

  it("does not inherit requester Access for a visible child on another model", async () => {
    const storePath = path.join(sessionDirs.make(), "sessions.json");
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: "agent:main:main", storePath },
      { sessionId: "parent", updatedAt: 1, cyberAccessProgram: "daybreak_red" },
    );
    const callGateway = mockGateway(visibleCreated);
    await makeVisibleTool({
      callGateway,
      config: { session: { store: storePath }, agents: { entries: { main: {} } } },
    }).execute("visible-inherit", { task: "triage", visible: true, model: "openai/other-model" });
    const [, createParams] = vi.mocked(callGateway).mock.calls[0] ?? [];
    expect(requireRecord(createParams, "sessions.create").cyberAccessProgram).toBeUndefined();
  });
}
