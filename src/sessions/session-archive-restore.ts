import { patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { captureSessionEntryMetadataRead } from "../config/sessions/session-entry-source-authority.js";
import {
  composeSessionSourceAssertion,
  sessionEntryCommitGuardOptions,
  type SessionSourceAssertion,
} from "../config/sessions/session-source-authority.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { SessionWorkStartChangedError } from "../config/sessions/work-start-error.js";
import { runSessionMutation } from "./session-controller.lifecycle.js";

/** Restore the selected archived generation after the caller authorizes human work. */
export async function restoreArchivedSession(params: {
  assertCurrent: SessionSourceAssertion;
  entry: SessionEntry;
  agentId?: string;
  sessionKey: string;
  storePath: string;
}): Promise<SessionEntry | undefined> {
  const { entry, sessionKey, storePath } = params;
  if (entry.archivedAt === undefined) {
    return entry;
  }
  const scope = { agentId: params.agentId, sessionKey, storePath };
  const metadata = captureSessionEntryMetadataRead(scope, params.assertCurrent);
  const snapshotSessionId = entry.sessionId;
  const snapshotArchivedAt = entry.archivedAt;
  const snapshotLifecycleRevision = entry.lifecycleRevision;
  const canRestore = (currentEntry: SessionEntry) =>
    currentEntry.sessionId === snapshotSessionId &&
    currentEntry.archivedAt === snapshotArchivedAt &&
    currentEntry.lifecycleRevision === snapshotLifecycleRevision;
  return await runSessionMutation({
    scope: storePath,
    identities: [sessionKey, snapshotSessionId],
    run: async () => {
      const currentEntry = metadata
        ? metadata.readCurrent()
        : await readSessionEntryReadOnlyInWorker(scope);
      if (!currentEntry || !canRestore(currentEntry)) {
        return currentEntry;
      }
      let assertCommitAllowed: SessionSourceAssertion | undefined = metadata
        ? () => {
            const current = metadata.readCurrent();
            if (!current || !canRestore(current)) {
              throw new SessionWorkStartChangedError(
                "Session changed while restoring archived work. Retry the request.",
              );
            }
          }
        : undefined;
      assertCommitAllowed = composeSessionSourceAssertion([
        params.assertCurrent,
        assertCommitAllowed,
      ]);
      if (currentEntry.worktree) {
        const { resolveSessionWorktree } = await import("../agents/worktrees/session-lifecycle.js");
        const workspace = await resolveSessionWorktree({
          binding: currentEntry.worktree,
          sessionKey,
          assertCurrent: assertCommitAllowed,
        });
        assertCommitAllowed = composeSessionSourceAssertion([
          assertCommitAllowed,
          workspace?.assertCurrent,
        ]);
      }
      const updatedEntry = await patchSessionEntryCore(
        scope,
        (current) =>
          canRestore(current)
            ? { archivedAt: undefined, archivedBy: undefined, archiveReason: undefined }
            : null,
        // The writer may have waited; revalidate the prepared binding at the actual commit edge.
        sessionEntryCommitGuardOptions(assertCommitAllowed),
      );
      return updatedEntry ?? undefined;
    },
  });
}
