import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { requireWorkerResourceReceipt } from "../plugins/worker-resource-receipt.js";
import type { RepositoryWorkspaceDiskAuthority } from "./session-repository-workspaces.types.js";

export function requireRepositoryWorkspaceDiskAuthority(
  value: unknown,
): RepositoryWorkspaceDiskAuthority {
  if (
    !isRecord(value) ||
    typeof value.environmentId !== "string" ||
    !/^\S{1,128}$/u.test(value.environmentId)
  ) {
    throw new Error("Repository workspace disk authority is invalid");
  }
  return {
    environmentId: value.environmentId,
    resourceReceipt: requireWorkerResourceReceipt(value.resourceReceipt),
  };
}
