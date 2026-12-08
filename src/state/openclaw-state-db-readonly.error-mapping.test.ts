import assert from "node:assert/strict";
import type { OwnedWorkerTask } from "@openclaw/worker-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createOwnedWorkerTaskPoolMock } from "../infra/worker-task-pool.mock.test-support.js";
import { PluginBlobStoreError } from "../plugin-state/plugin-blob-store.types.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  closeOpenClawStateDatabaseAsync as closeState,
  closeOpenClawStateDatabaseByPathAsync as closePath,
} from "./openclaw-state-db-cache.js";
import { expectCalls, makeReadSource } from "./openclaw-state-db-fixtures.test-support.js";
import { executeExistingOpenClawStateRead as readExisting } from "./openclaw-state-db-readonly.js";
import { withExistingOpenClawStateSchema as withExistingSchema } from "./openclaw-state-db-schema-policy.js";
import type {
  OpenClawStateReadReceipt,
  OpenClawStateReadReply,
  OpenClawStateReadRequest,
} from "./openclaw-state-read.types.js";
import { captureOpenClawStateReadWorkerContext as captureReadContext } from "./openclaw-state-worker-context.js";
import { encodeOpenClawStateWorkerError } from "./openclaw-state-worker-error.js";

const mock = vi.hoisted(() => ({
  run: vi.fn<() => Promise<OpenClawStateReadReply>>(),
  close: vi.fn<OwnedWorkerTask<OpenClawStateReadReply>["close"]>(),
  closePool: vi.fn<() => Promise<void>>(),
  closeResources: vi.fn<(key?: string) => Promise<void>>(),
  rotate: vi.fn<() => Promise<void>>(),
}));
vi.mock("../infra/worker-task-pool.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/worker-task-pool.js")>()),
  createOwnedWorkerTaskPool: () =>
    createOwnedWorkerTaskPoolMock<OpenClawStateReadRequest, OpenClawStateReadReply>({
      runTask: () => ({
        result: mock.run(),
        close: mock.close,
      }),
      close: mock.closePool,
      closeResources: mock.closeResources,
      rotate: mock.rotate,
    }),
}));

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    for (const method of [mock.close, mock.closePool, mock.closeResources, mock.rotate]) {
      method.mockResolvedValue();
    }
    vi.restoreAllMocks();
    await closeState();
    cleanup();
  }),
);
const reply: OpenClawStateReadReply = {
  ok: true,
  type: "backup.runs",
  sourceAdmitted: true,
  runs: [],
};
beforeEach(() => {
  mock.run.mockReset().mockResolvedValue(reply);
  for (const method of [mock.close, mock.closePool, mock.closeResources, mock.rotate]) {
    method.mockReset().mockResolvedValue();
  }
});
function source() {
  return makeReadSource(tempDirs, "state-read-error-phase-");
}
function mapper() {
  const mapped = new Error("mapped read failure");
  return {
    mapped,
    mapError: vi.fn((_error: unknown, _phase: OpenClawStateReadReceipt["phase"]) => mapped),
  };
}

it.each(["retired", "different-source", "schema"] as const)(
  "maps %s authority failure once before dispatching a read",
  async (kind) => {
    const options = source();
    const context =
      kind === "schema"
        ? withExistingSchema({ path: options.path }, () => captureReadContext(options))
        : captureReadContext(options);
    if (kind === "retired") {
      await closePath(options.path);
    }
    const { mapped, mapError } = mapper();
    const read = () =>
      readExisting(
        kind === "different-source" ? source() : options,
        { type: "backup.runs" },
        { context, mapError },
      );
    if (kind === "schema") {
      expect(read).toThrow(mapped);
    } else {
      await expect(Promise.resolve().then(read)).rejects.toBe(mapped);
    }
    expect(mapError).toHaveBeenCalledExactlyOnceWith(
      kind === "schema"
        ? expect.anything()
        : expect.objectContaining(
            kind === "retired"
              ? { code: "STATE_DATABASE_READ_ADMISSION_INVALIDATED" }
              : { message: "Shared-state read context does not match its selected source" },
          ),
      "before-read",
    );
    expectCalls(0, mock.run, mock.close);
  },
);
