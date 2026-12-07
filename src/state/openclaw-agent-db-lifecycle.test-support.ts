import { afterEach } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { agentDatabaseBorrowers } from "./openclaw-agent-db-borrower.js";
import type { OpenClawAgentDatabase } from "./openclaw-agent-db-contract.js";
import {
  closeCachedOpenClawAgentDatabase,
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "./openclaw-agent-db-lifecycle.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "./openclaw-state-db.js";

/** Release callers before native handles, and native handles before their files. */
export function useAgentDatabaseDirectories(beforeClose: () => void | Promise<void> = () => {}) {
  const directories = createTempDirTracker();
  afterEach(async () => {
    await beforeClose();
    await closeOpenClawAgentDatabasesAsync();
    closeOpenClawAgentDatabasesForTest();
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
    directories.cleanup();
  });
  return directories;
}

/**
 * Evict a cached handle as the cache's idle retirement would. The cache is the one owner of a
 * physical handle: one a store backend still borrows stays open until the borrow is released.
 */
export function evictIdleAgentDatabaseHandle(database: OpenClawAgentDatabase): boolean {
  if (agentDatabaseBorrowers.borrowers.get(database.db)?.size) {
    return false;
  }
  closeCachedOpenClawAgentDatabase(database);
  return true;
}
