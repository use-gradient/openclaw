import { vi } from "vitest";
import * as startupLog from "./server-startup-log.js";

export type GatewayStartupModuleMocks = {
  logGatewayStartup: (
    params: Parameters<typeof startupLog.logGatewayStartup>[0],
  ) => void | Promise<void>;
};

export function installGatewayStartupModuleMocks(
  mocks: GatewayStartupModuleMocks,
  restorers: Array<() => void>,
): void {
  // Existing hoisted mocks are stable across resetModules; never implement a mock with itself.
  if (startupLog.logGatewayStartup !== mocks.logGatewayStartup) {
    const spy = vi.spyOn(startupLog, "logGatewayStartup");
    spy.mockImplementation(async (params) => mocks.logGatewayStartup(params));
    restorers.push(() => spy.mockRestore());
  }
}

// Gate the actual lazy import; the exported hook factory remains synchronous.
export async function installGatewayHookModuleLoad(
  waitForLoad: () => Promise<void>,
  restorers: Array<() => void>,
): Promise<void> {
  const owner = await import("../plugins/hooks.js");
  // mock-isolation: Preserve the captured hook namespace while delaying only future imports.
  vi.doMock("../plugins/hooks.js", () => waitForLoad().then(() => owner));
  restorers.push(() => {
    // mock-isolation: Restore captured namespaces without resetting Gateway singletons.
    vi.doMock("../plugins/hooks.js", () => owner);
  });
}

export async function installGatewaySubagentModuleLoad(
  waitForLoad: () => Promise<void>,
  activate: typeof import("../agents/subagents/registry/subagent-registry.js").activateSubagentRegistry,
  restorers: Array<() => void>,
): Promise<void> {
  const owner = await import("../agents/subagents/registry/subagent-registry.js");
  // mock-isolation: Delay registry loading and observe activation without restoring live runs.
  vi.doMock("../agents/subagents/registry/subagent-registry.js", () =>
    waitForLoad().then(() => ({ ...owner, activateSubagentRegistry: activate })),
  );
  restorers.push(() => {
    // mock-isolation: Restore the captured registry without resetting live Gateway singletons.
    vi.doMock("../agents/subagents/registry/subagent-registry.js", () => owner);
  });
}
