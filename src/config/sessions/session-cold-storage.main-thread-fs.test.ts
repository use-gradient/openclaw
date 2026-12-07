import fs from "node:fs";
import { expect, it, vi } from "vitest";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import * as archiveWorkers from "./session-accessor.sqlite-archive.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";
import {
  restoreSessionColdTranscript,
  runSessionColdStorageMaintenance,
} from "./session-cold-storage.js";
import {
  createSessionColdStorageFixture,
  historicalId,
  maintenanceConfig,
} from "./session-cold-storage.test-support.js";

it("refuses archived restoration when its database is replaced at the commit grant", async () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const storePath = state.statePath("agents", "main", "agent", "openclaw-agent.sqlite");
    const fixture = await createSessionColdStorageFixture(storePath);
    await runSessionColdStorageMaintenance({ config: maintenanceConfig(storePath) });
    let before = fixture.snapshot();
    const detached = storePath + ".detached";
    let replaced = false;
    const original = archiveWorkers.runSqliteTranscriptArchiveWorkerOperation;
    const spy = vi
      .spyOn(archiveWorkers, "runSqliteTranscriptArchiveWorkerOperation")
      .mockImplementation((params) =>
        original(
          params.expectedMessageType === "reclaimed"
            ? {
                ...params,
                onCommitRequest() {
                  before = fixture.snapshot();
                  fs.renameSync(storePath, detached);
                  fs.writeFileSync(storePath, "replacement");
                  replaced = true;
                  params.onCommitRequest();
                },
              }
            : params,
        ),
      );
    try {
      await expect(restoreSessionColdTranscript(fixture.scope)).rejects.toThrow();
      expect(replaced).toBe(true);
      expect(fs.readFileSync(storePath, "utf8")).toBe("replacement");
    } finally {
      spy.mockRestore();
      if (replaced) {
        fs.unlinkSync(storePath);
        fs.renameSync(detached, storePath);
      }
    }
    expect(fixture.snapshot()).toEqual(before);
    expect(readSessionColdTranscript(fixture.database(), historicalId)).toBeDefined();
  }));
