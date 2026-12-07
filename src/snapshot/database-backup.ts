import fs from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { readBackupEngineImage } from "../infra/database-engine/physical-store-inspection.js";
import { readBackupEngine, type BackupEngine } from "../infra/database-engine/physical-store.js";
import { sha256File } from "../infra/directory-durability.js";
import type { SqliteSnapshotValidator } from "../infra/sqlite-snapshot.types.js";
export { readBackupEngine, readBackupEngineImage };
export type { BackupEngine };

export async function captureDatabaseArtifact(file: string) {
  await using handle = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  const stat = await handle.stat();
  if (!stat.isFile() || stat.nlink !== 1) {
    throw new Error(`Database artifact must be an unaliased regular file: ${file}`);
  }
  const { digest, bytes } = await sha256File(handle);
  return { path: file, sha256: digest, size: bytes };
}

export async function assertDatabaseArtifact(
  expected: Awaited<ReturnType<typeof captureDatabaseArtifact>>,
) {
  if (!isDeepStrictEqual(await captureDatabaseArtifact(expected.path), expected)) {
    throw new Error(`Database artifact changed: ${expected.path}`);
  }
}

/** Preserve the exact store and validate its captured rows before a migration can rewrite them. */
export async function createVerifiedDatabaseMigrationBackup(params: {
  sourcePath: string;
  targetPath: string;
  config: OpenClawConfig;
  assertCurrent: () => void;
  validate: SqliteSnapshotValidator;
}): Promise<{ path: string }> {
  params.assertCurrent();
  const { createVerifiedSqliteSnapshot } = await import("../infra/sqlite-snapshot.js");
  return createVerifiedSqliteSnapshot({
    sourcePath: params.sourcePath,
    targetPath: params.targetPath,
    preserveRowIds: true,
    beforePublish: params.assertCurrent,
    validate: params.validate,
  });
}
