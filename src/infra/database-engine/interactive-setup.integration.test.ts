import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getEnvironmentData } from "node:worker_threads";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  createBuiltRuntime,
  ISOLATED_RUNTIME_NODE_ARGS,
} from "../../commands/doctor-config-preflight.process.test-support.js";
import { localOnboardingStateKey } from "../../state/local-onboarding-state-shared.js";
import { resolveTestNodeExecPath } from "../../test-utils/node-process.js";
import { acquireTestPortBlock } from "../../test-utils/port-claims.js";
import { openNodeSqliteDatabase } from "../node-sqlite.js";
import {
  cliSqliteFiles,
  dropCliSchemas,
  inspectPostgresCliStore,
} from "./cli-storage.test-support.js";

const configured: unknown = getEnvironmentData("openclaw.test.state.conformance.connection");
const connection = typeof configured === "string" ? configured : undefined;
const roots = useAutoCleanupTempDirTracker(afterAll);
const nodeExecutable = resolveTestNodeExecPath();
const commandTimeoutMs = 60_000;
let runtimeRoot: string;

beforeAll(() => {
  runtimeRoot = createBuiltRuntime(roots.make("interactive-runtime-"));
});

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !connection)(`${engine} interactive setup`, () => {
    const scenarios = [
      { entry: "onboard", recoverConfig: false },
      { entry: "setup", recoverConfig: false },
      { entry: "crestodian", recoverConfig: false },
      ...(engine === "postgres"
        ? ([
            { entry: "onboard", recoverConfig: true },
            { entry: "bare-root", recoverConfig: true },
          ] as const)
        : []),
    ] as const;
    for (const { entry, recoverConfig } of scenarios) {
      const label =
        entry === "bare-root"
          ? "bare root preserves malformed-config Doctor guidance without opening storage"
          : `${entry}${recoverConfig ? " recovers malformed config, then" : ""} saves interactive setup and releases ownership for a Gateway`;
    }
  });
}
