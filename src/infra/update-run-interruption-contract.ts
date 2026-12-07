import type { UpdateResultPayload } from "./update-result-payload.js";
import type { UpdateRunRecord } from "./update-run-record.js";

export type InterruptedUpdateSettlement = {
  detail: string;
  expected: UpdateRunRecord;
  verification?: UpdateRunRecord["verification"];
  cleanup?: "pending" | "unknown" | "confirmed";
};

export type InterruptedUpdateSettlementResult = {
  accepted: boolean;
  retry?: true;
  run?: UpdateRunRecord;
  updateResult?: UpdateResultPayload;
};
