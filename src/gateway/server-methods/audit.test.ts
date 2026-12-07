import { expectDefined } from "@openclaw/normalization-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionDecisionCursorError } from "../../audit/execution-decision-receipts.js";
import { auditHandlers } from "./audit.js";

const { inspectExecutionIdentityRun } = vi.hoisted(() => ({
  inspectExecutionIdentityRun: vi.fn(),
}));

vi.mock("../../audit/execution-identity-context.js", () => ({ inspectExecutionIdentityRun }));

const unknownIdentity = {
  state: "unknown",
  reasonCode: "run_not_found",
  missingEvidence: ["run.record"],
  remediation: [],
};
const unknownCoverage = { state: "unknown", missingEvidence: ["run.record"] };
const unknownInspection = {
  schemaVersion: 1,
  run: { runId: "run-1", status: "unknown" },
  identity: {
    ...unknownIdentity,
    remediation: [{ code: "verify_run_id", text: "Verify the exact run id." }],
  },
  decisions: [],
  decisionDisplays: [],
  coverage: unknownCoverage,
};

function expectInvalid(respond: ReturnType<typeof vi.fn>, message?: unknown) {
  expect(respond).toHaveBeenCalledWith(
    false,
    undefined,
    message === undefined ? expect.any(Object) : expect.objectContaining({ message }),
  );
}

async function runAuditHandler(method: "audit.run.inspect", params: object) {
  const respond = vi.fn();
  await expectDefined(auditHandlers[method], "audit handler")({ params, respond } as never);
  return respond;
}

async function expectInspection(params: object, selected: object = params) {
  await runAuditHandler("audit.run.inspect", params);
  expect(inspectExecutionIdentityRun).toHaveBeenLastCalledWith(selected);
}

describe("audit gateway methods", () => {
  beforeEach(() => {
    inspectExecutionIdentityRun.mockReset().mockReturnValue(unknownInspection);
  });

  it("projects bounded run discovery and exact execution selection", async () => {
    const page = {
      runId: "run-1",
      executionLimit: 10,
      decisionCursor: "a:2000:42",
      decisionLimit: 25,
    };
    await expectInspection({ ...page, executionCursor: " 2 " }, { ...page, executionOffset: 2 });
    await expectInspection({ executionId: "execution-1", decisionLimit: 20 });
    await expectInspection({ executionId: "execution-1", decisionCursor: "1", decisionLimit: 20 });
  });

  it("serializes only the safe decision projection", async () => {
    const secrets = (...fields: string[]) =>
      Object.fromEntries(fields.map((field) => [field, `SYNTHETIC_PRIVATE_${field}`]));
    inspectExecutionIdentityRun.mockReturnValueOnce({
      ...unknownInspection,
      run: { runId: "run-1", executionId: "execution-1", status: "known" },
      identity: unknownIdentity,
      decisions: [
        {
          schemaVersion: 1,
          ...secrets("receiptId", "contextId", "executionId", "runId", "actionId"),
          occurredAt: 1,
          action: {
            family: "tool",
            operation: "execute",
            ...secrets("resourceRef", "targetRef", "summary"),
          },
          decision: { outcome: "allowed", ...secrets("reasonCode") },
          enforcement: {
            coverageState: "enforced",
            ...secrets("evaluatorRef"),
            policyRefs: ["SYNTHETIC_PRIVATE_policy"],
            grantRefs: ["SYNTHETIC_PRIVATE_grant"],
            contextFieldsUsed: [],
          },
          source: secrets("owner", "recordRef", "decisionBoundary"),
          missingEvidence: [],
          remediation: [secrets("code", "text")],
        },
      ],
    });

    const respond = await runAuditHandler("audit.run.inspect", { executionId: "execution-1" });
    const result = respond.mock.calls[0]?.[1];
    const json = JSON.stringify(result);

    expect(result).not.toHaveProperty("decisions");
    expect(result).toMatchObject({ decisionDisplays: [], coverage: expect.any(Object) });
    for (const rawKey of ["receiptId", "resolutionRef", "eventId"]) {
      expect(json).not.toContain(`"${rawKey}"`);
    }
    expect(json).not.toContain("SYNTHETIC_PRIVATE_");
  });

  it.each([
    ["001", 1],
    ["a:2000:42", undefined],
  ] as const)(
    "preserves mirrored decision cursor %s without inventing an execution offset",
    async (decisionCursor, executionOffset) => {
      const request = { runId: "run-1", decisionCursor, decisionLimit: 25 };
      await expectInspection(
        { ...request, executionCursor: decisionCursor },
        {
          ...request,
          executionLimit: 50,
          ...(executionOffset === undefined ? {} : { executionOffset }),
        },
      );
    },
  );

  it("rejects malformed run inspection before storage access", async () => {
    expectInvalid(await runAuditHandler("audit.run.inspect", { runId: "", extra: true }));
    for (const decisionCursor of ["0", "-1", "1.5", "1a", "a:1:2x", "9007199254740992"]) {
      expectInvalid(await runAuditHandler("audit.run.inspect", { runId: "run-1", decisionCursor }));
    }
    expectInvalid(
      await runAuditHandler("audit.run.inspect", {
        runId: "run-1",
        executionId: "execution-1",
      }),
    );
    expect(inspectExecutionIdentityRun).not.toHaveBeenCalled();
  });

  it("tells the operator how to recover from an expired decision cursor", async () => {
    inspectExecutionIdentityRun.mockImplementationOnce(() => {
      throw new ExecutionDecisionCursorError(
        "decision cursor is no longer retained; restart inspection without --cursor",
      );
    });

    const respond = await runAuditHandler("audit.run.inspect", {
      runId: "run-1",
      decisionCursor: "a:2000:42",
    });
    expectInvalid(
      respond,
      "decision cursor is no longer retained; restart inspection without --cursor",
    );
  });
});
