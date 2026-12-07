import { inSqliteStoreBackend } from "../infra/sqlite-store-thread.js";
import { resolveGlobalSet } from "../shared/global-singleton.js";
import { notifyListeners, registerListener } from "../shared/listeners.js";
export type SessionLifecycleEvent = {
  sessionKey: string;
  agentId?: string;
  parentSessionKey?: string;
  label?: string;
  displayName?: string;
  /** Runtime events preserve stored rows; entry events preserve worker placement facts. */
  scope?: "runtime" | "session-entry";
  /** The committed change affects model, account, or runtime catalog projection. */
  catalogChanged?: true;
} & (
  | { reason: string; swarmGroupId?: never; kind?: never; text?: never }
  | { reason: "swarm-note"; swarmGroupId: string; kind: "phase" | "log"; text: string }
);

export type SessionIdentityMutationTarget = {
  sessionId?: string;
  sessionKeys: readonly string[];
};

export type SessionIdentityMutation = {
  /** Physical source captured by the committing database owner. */
  databaseIdentity: string | symbol;
  /** Resolved operation scope for bare keys; qualified keys retain their own agent. */
  agentId: string;
} & (
  | {
      kind: "create" | "move" | "replace" | "reset";
      previous: SessionIdentityMutationTarget;
      current: SessionIdentityMutationTarget;
    }
  | {
      kind: "delete";
      previous: SessionIdentityMutationTarget;
    }
);

export type SessionIdentityMutationListener = (mutation: SessionIdentityMutation) => void;

type SessionLifecycleListener = (event: SessionLifecycleEvent) => void;

const SESSION_LIFECYCLE_LISTENERS = resolveGlobalSet<SessionLifecycleListener>(
  Symbol.for("openclaw.sessionLifecycleEventListeners"),
  "close-and-restart",
);
const SESSION_IDENTITY_MUTATION_LISTENERS = resolveGlobalSet<SessionIdentityMutationListener>(
  Symbol.for("openclaw.sessionIdentityMutationListeners"),
  "close-and-restart",
);
export function onSessionLifecycleEvent(listener: SessionLifecycleListener): () => void {
  return registerListener(SESSION_LIFECYCLE_LISTENERS, listener);
}

export function emitSessionLifecycleEvent(event: SessionLifecycleEvent): void {
  // ponytail: a store backend's emits stayed in its worker isolate; the host emits from the
  // commit receipt. Ceiling: drop the receipt round trip to emit only here.
  if (inSqliteStoreBackend()) {
    return;
  }
  notifyListeners(SESSION_LIFECYCLE_LISTENERS, event);
}

export function onSessionIdentityMutation(listener: SessionIdentityMutationListener): () => void {
  return registerListener(SESSION_IDENTITY_MUTATION_LISTENERS, listener);
}

export function emitSessionIdentityMutation(mutation: SessionIdentityMutation): void {
  if (inSqliteStoreBackend()) {
    return;
  }
  notifyListeners(SESSION_IDENTITY_MUTATION_LISTENERS, mutation);
}
