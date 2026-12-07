import { reconcileSessionWorktreeAvailability } from "../agents/worktrees/session-lifecycle.js";
import { executeExistingOpenClawStateRead } from "../state/openclaw-state-db-readonly.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import type { OpenClawStateReadResult } from "../state/openclaw-state-read.types.js";
import type { captureOpenClawStateReadWorkerContext } from "../state/openclaw-state-worker-context.js";
import {
  identity,
  type RetainedSessionRowDatabaseFacts,
  type Row,
} from "./session-row-projection-record.js";

export function prepareSessionRowSharedFacts({
  rows,
  facts,
  env,
  shared,
}: {
  rows: readonly Row[];
  facts: ReadonlyMap<string, RetainedSessionRowDatabaseFacts>;
  env: NodeJS.ProcessEnv;
  shared: ReturnType<typeof captureOpenClawStateReadWorkerContext>;
}) {
  const databasePath = resolveOpenClawStateSqlitePath(env);
  const sharedRows = rows.flatMap((row) => {
    const prepared = facts.get(identity(row));
    if (!prepared) {
      return [];
    }
    prepared.acpMeta = null;
    if (!prepared.entry?.worktree) {
      prepared.worktree = null;
    }
    if (!prepared.entry?.repositoryWorkspaceId) {
      prepared.repositoryWorkspace = null;
    }
    return prepared.repositoryWorkspace !== undefined && prepared.worktree !== undefined
      ? []
      : [{ row, prepared }];
  });
  if (!sharedRows.length) {
    return undefined;
  }
  return {
    assertCurrent: () => shared.admission.assertCurrent(),
    reply: executeExistingOpenClawStateRead(
      { env, path: databasePath },
      {
        type: "sessionRows.sharedFacts",
        entries: sharedRows.map(({ row, prepared }) => ({
          ...(prepared.worktree === undefined && prepared.entry?.worktree
            ? { worktreeId: prepared.entry.worktree.id }
            : {}),
          ...(prepared.repositoryWorkspace === undefined && prepared.entry?.repositoryWorkspaceId
            ? {
                repositoryWorkspace: {
                  agentId: row.agentId,
                  sessionKey: row.key,
                  workspaceId: prepared.entry.repositoryWorkspaceId,
                },
              }
            : {}),
        })),
      },
      { context: shared },
    ),
    async accept(
      reply: Extract<OpenClawStateReadResult, { type: "sessionRows.sharedFacts" }> | undefined,
    ) {
      for (const [index, { prepared }] of sharedRows.entries()) {
        const sharedFacts = reply?.rows[index];
        if (prepared.worktree === undefined) {
          prepared.worktree = await reconcileSessionWorktreeAvailability(
            sharedFacts?.worktree ?? undefined,
            env,
            shared.admission.assertCurrent,
          );
        }
        if (prepared.repositoryWorkspace === undefined) {
          prepared.repositoryWorkspace = sharedFacts?.repositoryWorkspace ?? null;
        }
      }
    },
  };
}
