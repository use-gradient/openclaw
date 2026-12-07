import type { ExecApprovalDecision } from "../../infra/exec-approvals.js";
import type { ExecApprovalManager, ExecApprovalRecord } from "../exec-approval-manager.js";
import { respondApprovalStorageUnavailable } from "./approval-shared.js";
import type { GatewayRequestContext, RespondFn } from "./types.js";

/** Capture the validated requester before any approval preparation can yield. */
/** Registers an approval record and converts manager registration errors to gateway errors. */
export async function registerPendingApprovalRecord<TPayload>(params: {
  manager: ExecApprovalManager<TPayload>;
  record: ExecApprovalRecord<TPayload>;
  timeoutMs: number;
  respond: RespondFn;
  context: GatewayRequestContext;
}): Promise<{ decision: Promise<ExecApprovalDecision | null> } | undefined> {
  try {
    const registration = await params.manager.register(params.record, params.timeoutMs);
    return registration;
  } catch (err) {
    respondApprovalStorageUnavailable({ ...params, operation: "request", error: err });
    return undefined;
  }
}
