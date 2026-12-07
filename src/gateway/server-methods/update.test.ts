import { describe, expect, it, vi } from "vitest";
import {
  validateUpdateHoldResult,
  validateUpdateStatusResult,
} from "../../../packages/gateway-protocol/src/index.js";
import type { GatewayRequestHandlerOptions } from "./types.js";
import { updateHandlers } from "./update.js";

async function call(method: keyof typeof updateHandlers, params: unknown) {
  const respond = vi.fn();
  await updateHandlers[method]!({ params, respond } as unknown as GatewayRequestHandlerOptions);
  return respond.mock.calls[0] as [boolean, unknown, { code: string; message: string }?];
}

describe("update handlers", () => {
  it("reports no update available", async () => {
    const [ok, result] = await call("update.status", {});
    expect(ok).toBe(true);
    expect(validateUpdateStatusResult(result)).toBe(true);
    expect(result).toEqual({ sentinel: null, updateAvailable: null });
  });

  it("refuses update.run", async () => {
    const [ok, , error] = await call("update.run", {});
    expect(ok).toBe(false);
    expect(error?.code).toBe("UNAVAILABLE");
  });

  it("answers hold, runs and report with the absent-subsystem shapes", async () => {
    const [holdOk, hold] = await call("update.hold", {});
    expect(holdOk).toBe(true);
    expect(validateUpdateHoldResult(hold)).toBe(true);
    expect(await call("update.runs.list", {})).toEqual([true, { runs: [] }]);
    const runId = "00000000-0000-4000-8000-000000000000";
    expect(await call("update.runs.get", { runId })).toEqual([true, { run: null }]);
    const [reportOk, , reportError] = await call("update.report", {
      action: "preview",
      attemptId: "missing",
    });
    expect(reportOk).toBe(false);
    expect(reportError?.code).toBe("INVALID_REQUEST");
  });
});
