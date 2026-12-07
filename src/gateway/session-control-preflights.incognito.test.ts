import "../test-utils/prepare-compiled-subprocesses.js";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/io.js";
import { memorySessionActorOwners } from "../config/sessions/session-actor-memory-owner.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { observeMainThreadSql } from "../test-utils/main-thread-sql-spies.test-support.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { sessionActivitySummaryHandlers } from "./server-methods/session-activity-summary.js";
import { sessionProviderReviewHandlers } from "./server-methods/sessions-provider-review.js";
import { soloClient } from "./server-methods/sessions-sharing.test-support.js";
import type { GatewayRequestHandlerOptions } from "./server-methods/types.js";
import type { SessionActivitySummaryService } from "./session-activity-summaries.js";
import * as sharing from "./session-sharing.js";

const tempDirs = useAutoCleanupTempDirTracker(afterAll);
const cfg = { agents: { entries: { main: {} } } };
const sessionKey = "agent:main:dashboard:incognito-preflight";
const sessionId = "private-preflight";
let env: NodeJS.ProcessEnv;
const location = () => ({
  agentId: "main",
  path: resolveIncognitoOpenClawAgentSqlitePath({ agentId: "main", env }),
});
let sql: ReturnType<typeof observeMainThreadSql>;

beforeEach(() => {
  sql = observeMainThreadSql();
});
afterEach(() => {
  sql.restore();
  vi.restoreAllMocks();
});

beforeAll(() => {
  env = { OPENCLAW_STATE_DIR: tempDirs.make("incognito-control-preflights-") };
  vi.stubEnv("OPENCLAW_STATE_DIR", env.OPENCLAW_STATE_DIR);
  setRuntimeConfigSnapshot(cfg, cfg);
});
afterAll(() => {
  memorySessionActorOwners.closeDatabase(location());
  clearRuntimeConfigSnapshot();
  vi.unstubAllEnvs();
});

function request(method: string, params: Record<string, unknown>): GatewayRequestHandlerOptions {
  const client = soloClient();
  client.connect.client.mode = "ui";
  return {
    req: { type: "req", id: "private-preflight", method, params },
    params,
    client,
    respond: vi.fn(),
    context: createDirectChatContext({ getRuntimeConfig: () => cfg }),
    isWebchatConnect: () => true,
  };
}

it("refuses private provider review before acquisition or SQL", async () => {
  const target = vi.spyOn(sharing, "resolveSessionSharingTargetAsync");
  const method = "sessions.providerReview.continue";
  const options = request(method, {
    sessionKey,
    sessionId,
    reviewId: "private-review",
    idempotencyKey: "private-run",
  });
  await sessionProviderReviewHandlers[method]!(options);
  expect(options.respond).toHaveBeenCalledWith(
    false,
    undefined,
    expect.objectContaining({
      code: "INVALID_REQUEST",
      message: "Could not continue this chat. Refresh its current findings before trying again.",
    }),
  );
  expect(target).not.toHaveBeenCalled();
  expect(memorySessionActorOwners.read(location())).toBeUndefined();
  sql.expectIdle();
});

it("reports private activity recaps unavailable without acquiring a source or scheduling work", async () => {
  const ensure = vi.fn<SessionActivitySummaryService["ensure"]>();
  const service: SessionActivitySummaryService = {
    beginCompletion: () => undefined,
    ensure,
    handleEvent() {},
    handleLifecycle() {},
    async dispose() {},
  };
  const target = vi.spyOn(sharing, "resolveSessionSharingTargetAsync");
  const options = request("sessions.activitySummary.ensure", {
    sessions: [{ key: sessionKey }],
  });
  options.context.sessionActivitySummaries = service;
  await sessionActivitySummaryHandlers[options.req.method]!(options);
  const activitySummary = { state: "unavailable", canEnsure: true };
  expect(options.respond).toHaveBeenCalledWith(true, {
    sessions: [{ key: sessionKey, agentId: "main", activitySummary }],
  });
  expect(ensure).not.toHaveBeenCalled();
  expect(target).not.toHaveBeenCalled();
  expect(memorySessionActorOwners.read(location())).toBeUndefined();
  sql.expectIdle();
});
