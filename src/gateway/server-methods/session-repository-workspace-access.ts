import { retainPreparedSessionSharingFacts } from "../../config/sessions/session-accessor.sqlite-entry-cache-publication-state.js";
import { projectSessionSharingEntry } from "../../config/sessions/session-accessor.sqlite-entry-cache.types.js";
import type { SessionEntryCurrentFacts } from "../../config/sessions/session-entry-current.types.js";
import { withSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { captureSessionEntryMetadataRead } from "../../config/sessions/session-entry-source-authority.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import { registerOpenClawAgentDatabaseAsyncResource } from "../../state/openclaw-agent-db-resources.js";
import { getSessionRepositoryWorkspaceStore } from "../../state/session-repository-workspaces.js";
import type { GatewaySessionEntryRead } from "../session-utils.js";

type LoadedSession = GatewaySessionEntryRead;

/** Repository identity never resolves through the Gateway's local workspace defaults. */
export async function resolveRepositoryWorkspaceAccess(
  loaded: LoadedSession,
  assertCallerCurrent: () => void,
) {
  const entry = loaded.entry;
  const workspaceId = entry?.repositoryWorkspaceId;
  if (!workspaceId) {
    return undefined;
  }
  const scope = {
    agentId: loaded.agentId,
    sessionKey: loaded.canonicalKey,
    storePath: loaded.storePath,
  };
  const metadata = captureSessionEntryMetadataRead(scope, assertCallerCurrent);
  let facts: ReturnType<typeof retainPreparedSessionSharingFacts> | undefined;
  let active = true;
  let unregister = () => {};
  const release = () => {
    active = false;
    facts?.release();
    unregister();
  };
  let readCurrent: () => SessionEntryCurrentFacts | undefined = () => metadata?.readCurrent();
  try {
    if (!metadata && !isIncognitoSessionKey(loaded.canonicalKey)) {
      await withSessionEntryReadOnlyInWorker(
        scope,
        assertCallerCurrent,
        async (read) => {
          if (!read.ok) {
            throw read.error;
          }
          if (!facts) {
            throw new Error("The cloud repository session source is unavailable.");
          }
          facts.initialize({
            entry: read.value && projectSessionSharingEntry(read.value),
            membership: new Set(),
          });
          readCurrent = () => facts?.readCurrent()?.entry;
        },
        (database, identity) => {
          facts = retainPreparedSessionSharingFacts({
            databaseIdentity: identity.key,
            sessionKey: loaded.canonicalKey,
            acquiring: true,
          });
          unregister = registerOpenClawAgentDatabaseAsyncResource({
            ...database,
            revoke: release,
            close: async () => release(),
          });
        },
      );
    }
    const store = getSessionRepositoryWorkspaceStore();
    const prepared = await store.prepare(workspaceId);
    const repository = prepared.current();
    if (
      !repository ||
      repository.agentId !== loaded.agentId ||
      repository.sessionKey !== loaded.canonicalKey
    ) {
      throw new Error("The cloud repository workspace is unavailable for this session.");
    }
    if (!entry?.sessionId) {
      throw new Error("The cloud repository session is unavailable.");
    }
    const sessionId = entry.sessionId;
    const assertSessionFacts = (
      current: SessionEntryCurrentFacts | undefined,
      expectedRevision?: number,
    ) => {
      const source = prepared.current();
      if (
        current?.sessionId !== sessionId ||
        current.repositoryWorkspaceId !== workspaceId ||
        (current.lifecycleRevision ?? null) !== (entry.lifecycleRevision ?? null) ||
        current.archivedAt !== entry.archivedAt ||
        source?.agentId !== repository.agentId ||
        source.sessionKey !== repository.sessionKey ||
        (expectedRevision !== undefined && source.revision !== expectedRevision)
      ) {
        throw new Error("The cloud repository workspace owner changed; refresh this session.");
      }
    };
    const assertSession = (expectedRevision?: number) => {
      assertCallerCurrent();
      if (!active) {
        throw new Error("The cloud repository session source is unavailable.");
      }
      assertSessionFacts(readCurrent(), expectedRevision);
    };
    assertSession(repository.revision);
    if (repository.diskAuthority) {
      throw new Error(
        "The repository disk is unavailable; reconnect its original runner before accessing files.",
      );
    }
    return {
      kind: "stored" as const,
      repository,
      store,
      assertCurrent: () => assertSession(repository.revision),
      [Symbol.dispose]: release,
    };
  } catch (error) {
    release();
    throw error;
  }
}
