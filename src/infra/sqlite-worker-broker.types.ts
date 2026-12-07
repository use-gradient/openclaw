import type { OpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import type { StateDatabaseSchemaLease } from "./gateway-state-owner.js";
import type { RuntimeWorkerGeneration } from "./runtime-worker-generation.js";
import type { SqliteWorkerCloseReceipt } from "./sqlite-worker-contract.js";
import type { SqliteWorkerAdmissionFactory } from "./sqlite-worker-operation-admission.js";

export type SqliteWorkerStoreOptions = {
  runtimeGeneration?: RuntimeWorkerGeneration;
  moduleUrl: URL;
  databasePath: string;
  input: unknown;
  existingOnly?: boolean;
  /** External databases historically used separate worker capacity. */
  isolation?: "external";
  admission?: { identity: string; birthtime?: string; assertCurrent(): void };
};

/** Exact failed-admission custody; in-process stores never leave cleanup pending. */
export type SqliteWorkerAdmissionCleanup = {
  readonly pending: boolean;
  close(): Promise<void>;
};

export type SqliteWorkerOpenCustody = {
  carrierClass?: "agent" | "shared-state" | "external";
  /** The caching owner synchronously seals an idle client, or declines reclamation. */
  retireIdle?: () => Promise<void> | undefined;
  onNativeLost?: (reason: Error) => void;
  signal?: AbortSignal;
  maintenanceScope?: OpenClawDatabaseMaintenanceScope;
  cleanupAccess?: Pick<StateDatabaseSchemaLease, "assertDatabaseAccess">;
  retainCleanup?: (cleanup: SqliteWorkerAdmissionCleanup) => void;
  onNativeStopped?: (
    stopped: Promise<void>,
    readCloseReceipt: () => SqliteWorkerCloseReceipt | undefined,
    readOpenRefused: () => boolean,
  ) => void;
  stateDatabasePath?: string;
  createAdmission?: SqliteWorkerAdmissionFactory;
  preparation?: unknown;
};

export type SqliteWorkerInputRetention = "snapshot" | "stream";
export type SqliteWorkerInputPreparation = {
  assertCurrent: () => void;
  /** Transfer to a dispatch that reaches enqueue synchronously, before returning its Promise. */
  handoff<T>(dispatch: () => Promise<T>): Promise<T>;
  release(): void;
};
