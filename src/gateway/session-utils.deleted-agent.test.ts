import { expect, test } from "vitest";
import { resolveSessionStoreKey } from "./session-store-key.js";
import { resolveDeletedAgentIdFromSessionKey as deletedAgent } from "./session-utils-store.js";

test("deleted-agent resolution rejects non-alias main keys when main is absent", () => {
  const cfg = { session: { mainKey: "work" }, agents: { entries: { ops: {} } } };
  const alias = resolveSessionStoreKey({ cfg, sessionKey: "agent:main:main" });
  expect(alias).toBe("agent:ops:work");
  for (const key of [alias, "global", "unknown", "main"]) {
    expect(deletedAgent(cfg, key), key).toBeNull();
  }
  expect(deletedAgent(cfg, "agent:main:discord:direct:u1")).toBe("main");
});
