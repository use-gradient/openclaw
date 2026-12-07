import path from "node:path";
import { expect, test, vi } from "vitest";
import type { SessionEntry } from "../config/sessions/types.js";
import { resolveSessionStoreKey } from "./session-store-key.js";
import {
  prepareDeletedAgentSessionCheck as prepareCheck,
  resolveDeletedAgentIdFromSessionKey as deletedAgent,
} from "./session-utils-store.js";
import { seedSessionEntries, withStateDirEnv } from "./session-utils.test-support.js";

type AcpMeta = NonNullable<SessionEntry["acp"]>;
const configured = { agents: { entries: { main: {} } } };
function acpMeta(agent: string, key: string, lastActivityAt = 1): AcpMeta {
  return {
    backend: "acpx",
    agent,
    runtimeSessionName: key,
    mode: "oneshot",
    state: "idle",
    lastActivityAt,
  };
}

test("deleted-agent resolution rejects non-alias main keys when main is absent", () => {
  const cfg = { session: { mainKey: "work" }, agents: { entries: { ops: {} } } };
  const alias = resolveSessionStoreKey({ cfg, sessionKey: "agent:main:main" });
  expect(alias).toBe("agent:ops:work");
  for (const key of [alias, "global", "unknown", "main"]) {
    expect(deletedAgent(cfg, key), key).toBeNull();
  }
  expect(deletedAgent(cfg, "agent:main:discord:direct:u1")).toBe("main");
});

test("deleted-agent checks require canonical ACP metadata instead of embedded entries", async () => {
  await withStateDirEnv("session-utils-acp-canonical-facts-", async () => {
    for (const agent of ["claude", "cursor"]) {
      const key = `agent:${agent}:acp:11111111-1111-4111-8111-111111111111`;
      const meta = acpMeta(agent, key);
      const entry = { sessionId: `synthetic-${agent}`, updatedAt: 1, acp: meta };
      expect(await prepareCheck({ cfg: configured, sessionKey: key, entry })).toBe(agent);
      expect(deletedAgent(configured, key, meta)).toBeNull();
      expect(deletedAgent(configured, `agent:${agent}:acp:binding:test`, meta)).toBe(agent);
    }
  });
});
