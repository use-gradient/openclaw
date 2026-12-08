import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { SqliteWorkerAdmissionRequest } from "../infra/sqlite-worker-operation-admission.js";
import type {
  RetainedWorkerTransactionAdmission,
  SqliteWorkerAdmissionHost,
} from "../infra/sqlite-worker-operation-settlement.js";
import { getAgentDeletionDatabaseCleanup } from "./agent-deletion-cleanup.js";
import type { OpenClawAgentDatabaseOptions } from "./openclaw-agent-db-contract.js";

// Stages are decided synchronously on this thread, so a granted lease admission is handed to
// its requester directly; a port bridge would wait on itself.
let leaseHandoff: SqliteWorkerAdmissionHost | undefined;

/** Take the lease admission granted by the request that just returned on this thread. */
export function takeAgentDeletionLeaseAdmission(): SqliteWorkerAdmissionHost | undefined {
  const host = leaseHandoff;
  leaseHandoff = undefined;
  return host;
}

/** Bind the request's cleanup owner, including accepted native work, before transferring a grant. */
export function captureAgentDeletionCleanupAdmission(
  options: OpenClawAgentDatabaseOptions,
  operation: RetainedWorkerTransactionAdmission,
  assertSourceCurrent: () => void,
) {
  const cleanup = getAgentDeletionDatabaseCleanup(options);
  if (!cleanup?.worker) {
    return undefined;
  }
  const worker = cleanup.worker;
  cleanup.assertCurrentHost();
  return {
    guard: worker.guard,
    assertCurrent: cleanup.assertCurrentHost,
    authorize(request: SqliteWorkerAdmissionRequest): boolean {
      const facts = request.facts;
      if (
        request.stage !== "prepare" ||
        !isRecord(facts) ||
        (facts.kind !== "agent-deletion-current" && facts.kind !== "agent-deletion-lease")
      ) {
        return false;
      }
      assertSourceCurrent();
      cleanup.assertCurrentHost();
      if (!isDeepStrictEqual(facts.guard, worker.guard)) {
        throw new Error("Agent deletion request differs from its live cleanup owner");
      }
      if (facts.kind === "agent-deletion-lease") {
        const leased = worker.lease.createAdmission(operation);
        leaseHandoff = leased.admission.host;
        void operation.settled.then(() => leased.admission.finish());
      }
      return true;
    },
  };
}
