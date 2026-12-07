import { pathToFileURL } from "node:url";
import { getEnvironmentData, setEnvironmentData } from "node:worker_threads";
import { afterAll, afterEach, beforeAll, beforeEach, vi } from "vitest";
import * as workerCpu from "../../src/infra/worker-cpu.js";
import { installSqliteStatementFaults } from "./sqlite-statement-fault.mjs";

type SqliteWorkerFault = { match: RegExp } & (
  | { name: string; sql: string }
  | { exitOnMatch: number }
);

/**
 * Register before fixture setup so retained workers inherit the disabled fault controls.
 * SQLite stores run on the test thread, so statement rules also apply in-process there;
 * `exitOnMatch` rules only end worker threads.
 */
export function useSqliteWorkerFault(rules: readonly SqliteWorkerFault[]) {
  const enabled = new Int32Array(
    new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * rules.length),
  );
  const serializedRules = rules.map(({ match, ...rule }) => ({
    ...rule,
    pattern: match.source,
    flags: match.flags,
  }));
  let restore: (() => void) | undefined;
  let restoreInProcess: (() => void) | undefined;
  beforeAll(async () => {
    restoreInProcess = installSqliteStatementFaults(
      await import("node:sqlite"),
      enabled,
      serializedRules,
    );
  });
  afterAll(() => restoreInProcess?.());
  const install = () => {
    restore?.();
    const create = workerCpu.createCpuTrackedWorker;
    const observed = vi
      .spyOn(workerCpu, "createCpuTrackedWorker")
      .mockImplementation((filename, options) => {
        if (options?.eval) {
          return create(filename, options);
        }
        const entry = typeof filename === "string" ? pathToFileURL(filename) : filename;
        const key = "openclaw.test.sqliteWorkerFault";
        const previous = getEnvironmentData(key);
        setEnvironmentData(key, {
          entry: entry.href,
          enabled: enabled.buffer,
          rules: serializedRules,
        });
        try {
          return create(new URL("./sqlite-worker-fault.worker.mjs", import.meta.url), options);
        } finally {
          setEnvironmentData(key, previous);
        }
      });
    restore = () => observed.mockRestore();
  };
  beforeAll(install);
  beforeEach(install);
  const disable = () => {
    for (let index = 0; index < rules.length; index++) {
      Atomics.store(enabled, index, 0);
    }
  };
  afterEach(() => {
    disable();
    restore?.();
  });
  afterAll(() => restore?.());
  return {
    enable(index = 0) {
      const rule = rules[index];
      Atomics.store(enabled, index, rule && "exitOnMatch" in rule ? rule.exitOnMatch : 1);
    },
    disable,
  };
}
