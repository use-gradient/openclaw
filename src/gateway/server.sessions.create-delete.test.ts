import { expect, test } from "vitest";
import { rpcReq } from "./test-helpers.js";
import { setupGatewaySessionsTestHarness } from "./test/server-sessions.test-helpers.js";

const { createSessionStoreDir, openClient } = setupGatewaySessionsTestHarness();

// A created session has a transcript, so deletion reclaims it on the archive worker, which
// opens its database through the host's admission port. An unanswered port hangs delete.
test("sessions.delete settles for a session made by sessions.create", async () => {
  await createSessionStoreDir();
  const { ws } = await openClient();
  const key = "agent:main:create-delete";
  try {
    const created = await rpcReq(ws, "sessions.create", { key, label: "create delete" }, 20_000);
    expect(created).toMatchObject({ ok: true, payload: { key } });
    const deleted = await rpcReq<{ archived: string[] }>(ws, "sessions.delete", { key }, 20_000);
    expect(deleted).toMatchObject({ ok: true, payload: { deleted: true, key } });
    expect(deleted.payload?.archived).toHaveLength(1);
  } finally {
    ws.close();
  }
}, 60_000);
