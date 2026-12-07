import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { coreGatewayHandlers } from "../server-methods.js";
import { listCoreGatewayMethodNames } from "./core-method-policy.js";

// Methods the Control UI, the macOS and iOS apps (and the macOS node worker) call. Our fork
// deletes server internals freely, but these must keep a table row and a handler.
const FRONTEND_METHODS: string[] = JSON.parse(
  fs.readFileSync(new URL("./frontend-methods.json", import.meta.url), "utf8"),
);
// Served by createGatewayAuxHandlers (approvals), not coreGatewayHandlers.
const AUX_HANDLED = new Set<string>([
  "approval.get",
  "approval.history",
  "approval.resolve",
  "exec.approval.get",
  "exec.approval.grants.list",
  "exec.approval.grants.revoke",
  "exec.approval.list",
  "exec.approval.resolve",
  "plugin.approval.list",
  "plugin.approval.resolve",
  "question.get",
  "question.list",
  "question.resolve",
  "secrets.store.delete",
  "secrets.store.list",
  "secrets.store.set",
]);

describe("frontend method contract", () => {
  it("keeps every frontend method in the core method table", () => {
    const table = new Set(listCoreGatewayMethodNames());
    expect(FRONTEND_METHODS.filter((name) => !table.has(name))).toEqual([]);
  });
  it("keeps a handler for every frontend method", () => {
    const missing = FRONTEND_METHODS.filter(
      (name) => !(name in coreGatewayHandlers) && !AUX_HANDLED.has(name),
    );
    expect(missing).toEqual([]);
  });
});
