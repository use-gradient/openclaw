import fs from "node:fs";
import { beforeEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import * as backoff from "../../infra/backoff.js";
import * as leaseStore from "../../state/openclaw-state-lease-store.js";
import { withWorktreeAllocationLease, type WorktreeAllocationGuard } from "./allocation.js";
import { WORKTREE_CAPACITY_RESERVATION_SCOPE } from "./capacity.js";
import { useInProcessWorktreeCapacityTransport } from "./capacity.test-support.js";
import { useWorktreeStateRoots } from "./state-fixture.test-support.js";

beforeEach(useInProcessWorktreeCapacityTransport);

const tempDirs = useWorktreeStateRoots();

const GiB = 1024 ** 3;
let root: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  root = tempDirs.make("worktree-allocation-");
  env = { ...process.env, OPENCLAW_STATE_DIR: root };
});
const allocate = <T>(body: (guard: WorktreeAllocationGuard) => Promise<T>) =>
  withWorktreeAllocationLease({ env }, body);
const reserve = (guard: WorktreeAllocationGuard, bytes = GiB, retained = false) =>
  guard.requireDiskSpace([{ path: root, bytes }], "fixture", retained);

it("closes delegated worker authority with its allocation callback", async () => {
  const retained = await allocate(async (guard) => guard);
  expect(() => retained.commitGuard()).toThrow();
  expect(() => retained.rollbackGuard()).toThrow();
  expect(() => retained.workerAuthority.assertCurrent?.()).toThrow();
  await expect(reserve(retained)).rejects.toThrow();
});

function mockDiskSpace() {
  vi.spyOn(fs, "statfsSync").mockReturnValue(
    Object.assign(fs.statfsSync(root), {
      bsize: 4096,
      bavail: (6 * GiB) / 4096,
      bfree: (6 * GiB) / 4096,
    }),
  );
}

it("joins a dependency installation that holds allocation beyond ten minutes", async () => {
  const entered = createDeferred();
  const release = createDeferred();
  const holder = allocate(async () => {
    entered.resolve();
    await release.promise;
  });
  await awaitGateBeforeSettlement(entered.promise, holder, "installer did not acquire allocation");
  const now = performance.now.bind(performance);
  let elapsed = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now() + elapsed);
  // Advance only contention's clock; the real lease and heartbeat remain live.
  vi.spyOn(backoff, "sleepWithAbort")
    .mockImplementationOnce(async () => {
      elapsed = 12 * 60_000;
    })
    .mockImplementationOnce(async () => {
      release.resolve();
      await holder;
    });
  try {
    await expect(allocate(async () => "joined")).resolves.toBe("joined");
  } finally {
    release.resolve();
    await holder;
  }
});

it("retries failed reservation cleanup before admitting later disk writes", async () => {
  mockDiskSpace();
  const release = leaseStore.releaseOpenClawStateLeaseInTransaction;
  const failure = new Error("injected reservation release failure");
  const fault = vi
    .spyOn(leaseStore, "releaseOpenClawStateLeaseInTransaction")
    .mockImplementation((database, identity) => {
      if (identity.scope === WORKTREE_CAPACITY_RESERVATION_SCOPE) {
        throw failure;
      }
      return release(database, identity);
    });
  await expect(allocate(async (guard) => reserve(guard, 3 * GiB, true))).rejects.toMatchObject({
    message: expect.stringContaining("disk reservation cleanup failed"),
    cause: failure,
  });
  fault.mockRestore();
  await expect(allocate(async (guard) => reserve(guard))).resolves.toBeUndefined();
});
