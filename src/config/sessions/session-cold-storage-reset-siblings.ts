import fs from "node:fs";
import path from "node:path";
import { readEngineAnchorIdentity } from "../../infra/database-engine/physical-store-inspection.js";
import { ignoreMissingPath } from "../../infra/errno.js";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  sqliteStringSet,
} from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import { openSqliteReadOnlyDatabase } from "../../infra/sqlite-snapshot-source.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import { registerOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import { listOpenClawRegisteredAgentDatabases } from "../../state/openclaw-agent-db-registry-listing.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import { createOpenClawAgentDatabasePathMatcher } from "../../state/openclaw-agent-db.paths.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import { resolveSessionArtifactDirectory } from "./paths.js";
import {
  SESSION_RESET_COLD_FILES_SCOPE,
  sessionColdResetStoreBinding,
} from "./session-cold-storage-reset-files.js";

export type SessionResetStorePaths = {
  configured?: readonly string[];
  previouslyReset?: readonly string[];
};

/** Offline reset can share digest-named files with a separately restored or configured store. */
export function findSiblingColdFiles(
  databasePath: string,
  names: readonly string[],
  stores: SessionResetStorePaths = {},
): { protectedNames: Set<string>; unverifiedSibling?: string } {
  const protectedNames = new Set<string>();
  if (!names.length) {
    return { protectedNames };
  }
  const directory = resolveSessionArtifactDirectory(databasePath);
  // Both a DB beside cold/ and the conventional sibling agent/*.sqlite resolve here.
  const directories =
    path.basename(directory) === "sessions"
      ? [directory, path.join(path.dirname(directory), "agent")]
      : [directory];
  const sameFile = createOpenClawAgentDatabasePathMatcher();
  const wanted = sqliteStringSet(names);
  function collect(db: EngineConnection) {
    if (!tableExists(db, "session_transcript_cold_archives")) {
      return;
    }
    const k = getNodeSqliteKysely<DB>(db);
    const keep = (rows: readonly { name: string }[]) => {
      for (const { name } of rows) {
        protectedNames.add(name);
      }
    };
    keep(
      executeSqliteQuerySync(
        db,
        k
          .selectFrom("session_transcript_cold_archives")
          .select("archive_name as name")
          .where("storage", "=", "file")
          .where("archive_name", "in", wanted),
      ).rows,
    );
    if (tableExists(db, "session_transcript_cold_archive_chunks")) {
      keep(
        executeSqliteQuerySync(
          db,
          k
            .selectFrom("session_transcript_cold_archive_chunks as chunk")
            .innerJoin(
              "session_transcript_cold_archives as archive",
              "archive.session_id",
              "chunk.session_id",
            )
            .select("chunk.archive_name as name")
            .where("archive.storage", "=", "file")
            .where("chunk.archive_name", "in", wanted),
        ).rows,
      );
    }
    registerOpenClawAgentDatabaseIdentity(db);
    keep(
      executeSqliteQuerySync(
        db,
        k
          .selectFrom("cache_entries")
          .select("key as name")
          .where("scope", "=", SESSION_RESET_COLD_FILES_SCOPE)
          .where("value_json", "=", sessionColdResetStoreBinding({ db }))
          .where("key", "in", wanted),
      ).rows,
    );
  }
  const candidates = new Set<string>();
  for (const dir of directories) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      ignoreMissingPath(error);
      continue;
    }
    for (const entry of entries) {
      if (entry.name.endsWith(".sqlite") && (entry.isFile() || entry.isSymbolicLink())) {
        candidates.add(path.join(dir, entry.name));
      }
    }
  }
  const coldDirectory = path.join(directory, "cold");
  for (const sibling of [
    ...(stores.configured ?? []),
    ...listOpenClawRegisteredAgentDatabases().map((store) => store.path),
  ]) {
    if (sameFile(path.join(resolveSessionArtifactDirectory(sibling), "cold"), coldDirectory)) {
      candidates.add(sibling);
    }
  }
  for (const sibling of candidates) {
    if (
      sameFile(sibling, databasePath) ||
      stores.previouslyReset?.some((done) => sameFile(sibling, done))
    ) {
      continue;
    }
    try {
      if (!fs.statSync(sibling, { throwIfNoEntry: false })?.isFile()) {
        continue;
      }
      using anchor = openSqliteReadOnlyDatabase(sibling, { readOnly: true });
      readEngineAnchorIdentity(anchor, sibling);
      runSqliteReadSnapshotSync(anchor, () => collect(anchor));
    } catch (cause) {
      return {
        protectedNames,
        unverifiedSibling: `Cannot verify cold file references in ${sibling}: ${String(cause)}`,
      };
    }
  }
  return { protectedNames };
}
