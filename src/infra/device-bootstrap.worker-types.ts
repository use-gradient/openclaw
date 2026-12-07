import type { DeviceBootstrapProfile } from "../shared/device-bootstrap-profile.js";
import type { DeviceBootstrapTokenRecord, PairedDevice } from "./device-pairing.types.js";

export const DEVICE_BOOTSTRAP_TOKEN_TTL_MS = 10 * 60 * 1000;
// Cloud-worker setup tokens keep their original bound: bootstrap, bundle transfer and enrollment.
const MAX_NODE_BOOTSTRAP_TIMEOUT_MS = 30 * 60_000 + 60 * 60_000 + 5 * 60_000 + 10 * 60_000;

export function resolveDeviceBootstrapTokenExpiresAtMs(
  record: Pick<DeviceBootstrapTokenRecord, "issuedAtMs" | "setupId" | "profile">,
): number {
  const ttlMs =
    record.setupId && record.profile?.purpose === "cloud-worker"
      ? MAX_NODE_BOOTSTRAP_TIMEOUT_MS
      : DEVICE_BOOTSTRAP_TOKEN_TTL_MS;
  return record.issuedAtMs + ttlMs;
}

export type BoundDeviceBootstrapContext = {
  profile: DeviceBootstrapProfile;
  setupId?: string;
};

export type DeviceBootstrapBoundContextInput = {
  token: string;
  deviceId: string;
  publicKey: string;
  nowMs: number;
};

export type CloudWorkerSetupMutationAdmission = {
  environmentId: string;
  setupId: string;
  credentialDigest: string;
  provisionOperationId: string;
  ownerEpoch: number;
};

export type DeviceBootstrapMutationAdmission =
  | { kind: "bootstrap.consume"; pairedDevice: PairedDevice | null; expiresAtMs: number }
  | { kind: "bootstrap.token"; expiresAtMs: number }
  | ({ kind: "bootstrap.cloudWorkerSetup" } & CloudWorkerSetupMutationAdmission);
