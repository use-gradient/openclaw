import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setSqliteBusyTimeout } from "../infra/sqlite-busy-timeout.js";
import {
  invalidateSqliteSchemaFacts,
  runSqliteReadOperationSync,
} from "../infra/sqlite-schema-facts.js";
import { openSqliteReadOnlyDatabase } from "../infra/sqlite-snapshot-source.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { agentDatabaseBorrowers as cache } from "./openclaw-agent-db-borrower.js";
import { type OpenClawAgentDatabaseOwnerInspection } from "./openclaw-agent-db-contract.js";
import {
  assertSupportedAgentSchemaVersion,
  readExistingAgentSchemaMeta,
} from "./openclaw-agent-db-schema-read.js";
import { OPENCLAW_SQLITE_BUSY_TIMEOUT_MS } from "./openclaw-state-db-contract.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";

/** Doctor needs the durable owner even if a previous runtime open admitted another ID. */
export async function inspectFreshAgentDatabaseOwner(
  pathname: string,
): Promise<OpenClawAgentDatabaseOwnerInspection> {
  return inspectOpenClawAgentDatabaseOwner(pathname, { revalidateSchema: true });
}

/** Read a database's durable role and agent owner without mutating it. */
export function inspectOpenClawAgentDatabaseOwner(
  pathname: string,
  options?: { revalidateSchema: true },
): OpenClawAgentDatabaseOwnerInspection {
  let db: DatabaseSync | undefined;
  try {
    // Failed opens retain a disposal-only handle whose agentId is the request,
    // not a verified owner. Only admitted handles can answer from cache.
    const resolvedPath = path.resolve(pathname);
    const opened = cache.databases.get(resolvedPath);
    if (!options?.revalidateSchema && opened?.db.isOpen && !cache.failures.has(resolvedPath)) {
      runSqliteReadOperationSync(opened.db, () =>
        assertSupportedAgentSchemaVersion(opened.db, pathname),
      );
      cache.idleTimers.get(opened.db)?.refresh();
      return { status: "owned", agentId: opened.agentId };
    }
    db = openSqliteReadOnlyDatabase(pathname, { readOnly: true });
    setSqliteBusyTimeout(db, OPENCLAW_SQLITE_BUSY_TIMEOUT_MS);
    if (options?.revalidateSchema) {
      invalidateSqliteSchemaFacts(db);
      if (tableExists(db, "openclaw_engine_anchor")) {
        // An anchor under a SQLite selection is not an ownerless legacy database.
        return { status: "unreadable" };
      }
    }
    assertSupportedAgentSchemaVersion(db, pathname);
    const existing = readExistingAgentSchemaMeta(db);
    if (!existing) {
      return { status: "unowned" };
    }
    if (existing.role !== "agent" || !existing.agentId) {
      return { status: "unreadable" };
    }
    return { status: "owned", agentId: normalizeAgentId(existing.agentId) };
  } catch {
    return { status: "unreadable" };
  } finally {
    db?.close();
  }
}
