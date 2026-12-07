import fs from "node:fs/promises";
import { StatementSync } from "node:sqlite";
import { expect, it } from "vitest";
import { observeSqliteReadSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import { collectLegacyCronStoreHealthFindings } from "../commands/doctor/cron/index.js";
import { getTrackedWorkerLifecycleSnapshot } from "../infra/worker-cpu.js";
import { observeMainThreadFs } from "../test-utils/main-thread-fs-spies.test-support.js";
import { makeCronJob } from "./delivery.test-helpers.js";
import { resolveCronJobsStorePath, saveCronQuarantinedJobs } from "./store.js";
import { withCronStore } from "./store.worker.test-support.js";
import {
  inspectCronJobsReadOnly,
  loadCronJobsStoreWithConfigJobsReadOnlyByKey,
} from "./store/read-only.js";
import type { CronStoreFile } from "./types.js";

async function sidecars(databasePath: string): Promise<string[]> {
  const present: string[] = [];
  for (const suffix of ["-wal", "-shm"]) {
    if (
      await fs.stat(`${databasePath}${suffix}`).then(
        () => true,
        () => false,
      )
    ) {
      present.push(suffix);
    }
  }
  return present;
}

it("leaves absent cron state absent without synchronous filesystem probes", () =>
  withCronStore("cron-readonly-absent", async (state) => {
    using observation = observeMainThreadFs();
    const loaded = await loadCronJobsStoreWithConfigJobsReadOnlyByKey("absent", state.env);
    expect(loaded.store.jobs).toEqual([]);
    expect(observation.calls()).toEqual({});
  }));

it("reads cron state in process without starting a worker", () =>
  withCronStore("cron-readonly-in-process", async (state) => {
    await state.save({ version: 1, jobs: [makeCronJob({})] });
    const starts = () =>
      getTrackedWorkerLifecycleSnapshot().workerLifecycle.reduce(
        (total, worker) => total + worker.started,
        0,
      );
    const before = starts();
    expect((await state.read()).store.jobs).toHaveLength(1);
    expect(starts()).toBe(before);
  }));

it.each([false, true])(
  "reports persisted quarantine through Doctor without touching diagnostics (cold=%s)",
  async (cold) => {
    await withCronStore("cron-quarantine-doctor", async (state) => {
      await saveCronQuarantinedJobs({
        storePath: resolveCronJobsStorePath(),
        entries: [{ sourceIndex: 0, reason: "missing-schedule", job: { id: "quarantined-job" } }],
        nowMs: 123,
      });
      if (cold) {
        await state.close();
      }
      const observation = observeSqliteReadSql(StatementSync.prototype);
      try {
        const findings = await collectLegacyCronStoreHealthFindings({ cfg: {} });
        expect(
          findings.find((finding) => finding.requirement === "quarantined-cron-rows"),
        ).toMatchObject({ message: expect.stringContaining("1 quarantined cron job row") });
        expect(observation.queries.some((sql) => sql.includes('"diagnostic_events"'))).toBe(false);
      } finally {
        observation.restore();
      }
    });
  },
);

it.each([false, true])(
  "loads cold cron state without changing it, artifact preservation=%s",
  async (preserveArtifacts) => {
    await withCronStore("cron-readonly-cold", async (state) => {
      const job = makeCronJob({
        name: "scheduled café 🦞",
        sessionTarget: "main",
        payload: { kind: "systemEvent", text: "persisted event" },
        state: { nextRunAtMs: 60_001 },
      });
      const store: CronStoreFile = { version: 1, jobs: [job] };
      await state.save(store);
      await state.close();
      const before = await state.bytes();
      expect(await sidecars(state.databasePath)).toEqual([]);
      const loaded = await state.read(preserveArtifacts);
      expect(loaded.store).toEqual(store);
      expect(await state.bytes()).toEqual(before);
      if (preserveArtifacts) {
        expect(await sidecars(state.databasePath)).toEqual([]);
      }
    });
  },
);

it("reads every partition for Doctor without leaving WAL or SHM files", () =>
  withCronStore("cron-readonly-doctor-inventory", async (state) => {
    await state.save({ version: 1, jobs: [makeCronJob({ id: "inventory-job" })] });
    await state.close();
    const before = await state.bytes();
    const inventory = await inspectCronJobsReadOnly(state.env);
    expect(inventory.map((job) => job.id)).toContain("inventory-job");
    expect(await state.bytes()).toEqual(before);
    expect(await sidecars(state.databasePath)).toEqual([]);
  }));

it("keeps legacy reads immutable", () =>
  withCronStore("cron-readonly-legacy", async (state) => {
    const empty = await state.read();
    expect(empty.store).toEqual({ version: 1, jobs: [] });
    await expect(fs.stat(state.databasePath)).rejects.toMatchObject({ code: "ENOENT" });
    await state.createDatabase("CREATE TABLE legacy_marker(value TEXT); PRAGMA user_version = 1;");
    const before = await state.bytes();
    expect(await state.read(true)).toEqual(empty);
    for (let read = 0; read < 3; read++) {
      expect(await state.read()).toEqual(empty);
    }
    expect(await state.bytes()).toEqual(before);
  }));

it("preserves native diagnostic errors without repairing an incompatible cron table", async () => {
  await withCronStore("cron-readonly-diagnostic", async (state) => {
    await state.createDatabase("CREATE TABLE cron_jobs(legacy_column TEXT)");
    const before = await state.bytes();
    await expect(state.read()).rejects.toMatchObject({
      code: "ERR_SQLITE_ERROR",
      message: expect.stringContaining("no such column"),
    });
    expect(await state.bytes()).toEqual(before);
  });
});
