import { describe, expect, it } from "vitest";
import { resolveReconnectBackoff } from "../../packages/gateway-client/src/client.js";
import { resolveNodeReconnectBackoff } from "./reconnect-backoff.js";

describe("node reconnect backoff", () => {
  it("is unset unless configured", () => {
    expect(resolveNodeReconnectBackoff({})).toBeUndefined();
    expect(
      resolveNodeReconnectBackoff({ OPENCLAW_NODE_RECONNECT_INITIAL_MS: "abc" }),
    ).toBeUndefined();
  });

  it("reads the environment", () => {
    expect(
      resolveNodeReconnectBackoff({
        OPENCLAW_NODE_RECONNECT_INITIAL_MS: "5",
        OPENCLAW_NODE_RECONNECT_MAX_MS: "100",
      }),
    ).toEqual({ initialMs: 5, maxMs: 100 });
  });

  it("keeps the client defaults and bounds overrides", () => {
    expect(resolveReconnectBackoff()).toEqual({ initialMs: 1_000, multiplier: 2, maxMs: 30_000 });
    expect(resolveReconnectBackoff({ initialMs: 5, maxMs: 100 })).toEqual({
      initialMs: 5,
      multiplier: 2,
      maxMs: 100,
    });
    expect(resolveReconnectBackoff({ initialMs: 500, maxMs: 10 })).toMatchObject({ maxMs: 500 });
    expect(resolveReconnectBackoff({ initialMs: -1 })).toMatchObject({ initialMs: 1_000 });
  });
});
