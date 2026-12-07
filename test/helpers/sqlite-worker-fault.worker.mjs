import { getEnvironmentData, setEnvironmentData } from "node:worker_threads";
import { installSqliteStatementFaults } from "./sqlite-statement-fault.mjs";

const key = "openclaw.test.sqliteWorkerFault";
const { entry, enabled: buffer, rules } = getEnvironmentData(key);
setEnvironmentData(key, undefined);
if (process.versions.bun) {
  const { ensureSqliteLibrarySelected } = await import("../../src/infra/bun-sqlite-library.ts");
  ensureSqliteLibrarySelected();
}
installSqliteStatementFaults(await import("node:sqlite"), new Int32Array(buffer), rules, () =>
  process.exit(1),
);
await import(entry);
