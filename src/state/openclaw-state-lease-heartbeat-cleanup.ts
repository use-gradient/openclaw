/** Cleanup custody for a lease heartbeat; renewal now runs on the Gateway thread. */
export type LeaseHeartbeatCleanup = {
  readonly pending: boolean;
  close(): Promise<void>;
};
