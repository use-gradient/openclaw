import { getRegistryWorktreeInDatabase } from "../agents/worktrees/registry-read.kernel.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { runSqliteReadSnapshotSync } from "../infra/sqlite-transaction.js";
import type { OpenClawStateReadCommand } from "./openclaw-state-read.types.js";
import { findSessionRepositoryWorkspaceInDatabase } from "./session-repository-workspaces.kernel.js";

export function readSessionRowsSharedFacts(
  db: EngineConnection,
  command: Extract<OpenClawStateReadCommand, { type: "sessionRows.sharedFacts" }>,
) {
  const readSharedFacts = () => {
    return {
      type: command.type,
      rows: command.entries.map((entry) => {
        const workspace = entry.repositoryWorkspace
          ? findSessionRepositoryWorkspaceInDatabase(db, entry.repositoryWorkspace)
          : undefined;
        return {
          ...(entry.worktreeId
            ? { worktree: getRegistryWorktreeInDatabase(db, entry.worktreeId) ?? null }
            : {}),
          ...(entry.repositoryWorkspace
            ? {
                repositoryWorkspace:
                  workspace?.workspaceId === entry.repositoryWorkspace.workspaceId
                    ? workspace
                    : null,
              }
            : {}),
        };
      }),
    };
  };
  return command.entries.some((entry) => entry.repositoryWorkspace || entry.worktreeId)
    ? runSqliteReadSnapshotSync(db, readSharedFacts)
    : readSharedFacts();
}
