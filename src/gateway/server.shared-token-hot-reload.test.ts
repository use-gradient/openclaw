import fs from "node:fs/promises";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { acquireTestPortBlock } from "../test-utils/port-claims.js";
import {
  loadGatewayConfig,
  openAuthenticatedGatewayWs,
  waitForGatewayWsClose,
} from "./shared-auth.test-helpers.js";
import {
  installGatewayTestHooks,
  rpcReq,
  startTestGatewayServer,
  testState,
} from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

const OLD_TOKEN = "shared-token-old";
const NEW_TOKEN = "shared-token-new";

it("config.set invalidates shared-token sessions with automatic reload disabled", async () => {
  const originalAuth = testState.gatewayAuth;
  const configPath = process.env.OPENCLAW_CONFIG_PATH;
  if (!configPath) {
    throw new Error("OPENCLAW_CONFIG_PATH missing in gateway test environment");
  }
  testState.gatewayAuth = undefined;
  let server: Awaited<ReturnType<typeof startTestGatewayServer>> | undefined;
  let ws: Awaited<ReturnType<typeof openAuthenticatedGatewayWs>> | undefined;
  try {
    await fs.writeFile(
      configPath,
      JSON.stringify({
        gateway: {
          auth: { mode: "token", token: OLD_TOKEN },
          reload: { mode: "off" },
        },
      }),
    );
    const portClaim = await acquireTestPortBlock({ offsets: [0, 1, 2, 3, 4] });
    server = await startTestGatewayServer(portClaim, { controlUiEnabled: true });
    ws = await openAuthenticatedGatewayWs(portClaim.port, OLD_TOKEN);
    const current = await loadGatewayConfig(ws);
    const gateway = asOptionalRecord(current.config.gateway);
    const params = {
      baseHash: current.hash,
      raw: JSON.stringify({
        ...current.config,
        gateway: {
          ...gateway,
          auth: { ...asOptionalRecord(gateway?.auth), mode: "token", token: NEW_TOKEN },
        },
      }),
    };
    const closed = waitForGatewayWsClose(ws, 30_000);
    const result = await rpcReq(ws, "config.set", params);
    await expect(closed).resolves.toEqual({ code: 4001, reason: "gateway auth changed" });
    expect(result.ok).toBe(true);
  } finally {
    ws?.close();
    testState.gatewayAuth = originalAuth;
    await server?.close();
  }
});
