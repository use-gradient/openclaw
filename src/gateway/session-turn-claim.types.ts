/** Session identity a persisted turn claim belongs to. */
export type WorkerSessionPlacementIdentity = {
  sessionId: string;
  agentId: string;
  sessionKey: string;
};

export type WorkerSessionTurnOwner =
  | { kind: "local"; environmentId?: string; ownerEpoch?: number }
  | { kind: "worker"; environmentId: string; ownerEpoch: number };

/** Turn claim identity persisted with GitHub publication requests. */
export type WorkerSessionTurnClaim = {
  sessionId: string;
  claimId: string;
  runId: string;
  placementGeneration: number;
  owner: WorkerSessionTurnOwner;
};
