import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { closeOpenClawAgentDatabaseByPathAsync } from "../../state/openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { prepareForeignLiveSessionPendingInputEntries } from "./session-accessor.pending-inputs.js";
import { prepareSqliteTranscriptReadScope } from "./session-accessor.sqlite-scope.js";

it.each([
  { locator: "shared.sqlite", file: "shared.sqlite", logicalAgent: "worker", registry: true },
  { locator: "shared.json", file: "shared.sqlite", logicalAgent: "ops", registry: true },
  { locator: "shared.json", file: "shared.ops.sqlite", logicalAgent: "ops", registry: true },
  { locator: "external.sqlite", file: "external.sqlite", logicalAgent: "worker", registry: false },
])("prepares $locator at $file without logical-owner substitution", async (fixture) => {
  await withOpenClawTestState({ label: "session-physical-target" }, async (state) => {
    const databasePath = path.join(state.root, fixture.file);
    openOpenClawAgentDatabase({
      agentId: "ops",
      path: databasePath,
    });
    await closeOpenClawAgentDatabaseByPathAsync(databasePath);
    const stateDir = path.join(state.root, "empty-state");
    const resolved = await prepareSqliteTranscriptReadScope({
      agentId: fixture.logicalAgent,
      ...(fixture.registry ? {} : { env: { ...process.env, OPENCLAW_STATE_DIR: stateDir } }),
      sessionKey: `agent:${fixture.logicalAgent}:main`,
      sessionId: "physical-target",
      storePath: path.join(state.root, fixture.locator),
    });
    expect(resolved).toMatchObject({ agentId: fixture.logicalAgent, path: databasePath });
    expect(resolved.databaseAgentId ?? resolved.agentId).toBe("ops");
    if (!fixture.registry) {
      expect(resolved.databaseAgentId).toBe("ops");
      expect(fs.existsSync(path.join(stateDir, "state", "openclaw.sqlite"))).toBe(false);
    }
  });
});

it("prepares foreign input exclusion before a session database is created", async () => {
  await withOpenClawTestState({ label: "first-input-target" }, async (state) => {
    const storePath = path.join(state.root, "uncreated", "openclaw-agent.sqlite");
    const read = await prepareForeignLiveSessionPendingInputEntries({
      agentId: "main",
      sessionKey: "agent:main:first-turn",
      sessionId: "first-turn",
      storePath,
    });
    expect(await read()).toEqual(new Map());
    expect(fs.existsSync(storePath)).toBe(false);
  });
});
