// Metadata-only operator audit run inspection over the canonical shared SQLite ledger.
import {
  ErrorCodes,
  errorShape,
  type AuditRunInspectResult,
  validateAuditRunInspectParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { parsePositiveAuditCursor } from "../../audit/audit-cursor.js";
import {
  ExecutionDecisionCursorError,
  isExecutionDecisionCursor,
} from "../../audit/execution-decision-receipts.js";
import { inspectExecutionIdentityRun } from "../../audit/execution-identity-context.js";
import type { InternalAuditRunInspectResult } from "../../audit/execution-identity-inspection.types.js";
import type { GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

function serializeAuditRunInspectResult(
  inspected: InternalAuditRunInspectResult,
): AuditRunInspectResult {
  const result: AuditRunInspectResult = {
    schemaVersion: inspected.schemaVersion,
    run: inspected.run,
    identity: inspected.identity,
    decisionDisplays: inspected.decisionDisplays,
    coverage: inspected.coverage,
  };
  if (inspected.nextDecisionCursor !== undefined) {
    result.nextDecisionCursor = inspected.nextDecisionCursor;
  }
  if (inspected.nextExecutionCursor !== undefined) {
    result.nextExecutionCursor = inspected.nextExecutionCursor;
  }
  return result;
}

function isOwnerDecisionCursor(value: string): boolean {
  return parsePositiveAuditCursor(value) === null && isExecutionDecisionCursor(value);
}

export const auditHandlers: GatewayRequestHandlers = {
  "audit.run.inspect": async ({ params, respond }) => {
    if (!assertValidParams(params, validateAuditRunInspectParams, "audit.run.inspect", respond)) {
      return;
    }
    const decisionCursor = params.decisionCursor;
    const executionOffset =
      typeof params.runId !== "string" ||
      (params.executionCursor === decisionCursor &&
        decisionCursor !== undefined &&
        isOwnerDecisionCursor(decisionCursor))
        ? undefined
        : parsePositiveAuditCursor(params.executionCursor);
    if (
      (decisionCursor !== undefined && !isExecutionDecisionCursor(decisionCursor)) ||
      executionOffset === null
    ) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "invalid audit.run.inspect cursor"),
      );
      return;
    }
    try {
      respond(
        true,
        serializeAuditRunInspectResult(
          await inspectExecutionIdentityRun({
            ...(typeof params.runId === "string"
              ? {
                  runId: params.runId,
                  ...(executionOffset !== undefined ? { executionOffset } : {}),
                  executionLimit: params.executionLimit ?? 50,
                }
              : { executionId: params.executionId! }),
            ...(decisionCursor !== undefined ? { decisionCursor } : {}),
            decisionLimit: params.decisionLimit ?? 50,
          }),
        ),
      );
    } catch (error) {
      if (error instanceof ExecutionDecisionCursorError) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, error.message));
        return;
      }
      throw error;
    }
  },
};
