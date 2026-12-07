import { existsSync } from "node:fs";
import path from "node:path";
import { type Command } from "commander";
import { formatErrorMessage } from "../../infra/errors.js";
import { defaultRuntime, writeRuntimeJson, writeRuntimeStdout } from "../../runtime.js";
import { OPENCLAW_DATABASE_SCHEMA_DOCS_URL } from "../../state/openclaw-state-db-contract.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { formatCliJsonFailure } from "../failure-output.js";
import { applyParentDefaultHelpAction } from "./parent-default-help.js";

type DatabaseOutputOptions = { json?: boolean };

function writeDatabaseError(error: unknown, json: boolean): void {
  if (json) {
    writeRuntimeJson(defaultRuntime, formatCliJsonFailure(error));
  } else {
    defaultRuntime.error(formatErrorMessage(error));
  }
  defaultRuntime.exit(1);
}

async function runDatabasePreflight(
  databasePath: string,
  options: DatabaseOutputOptions & { agentId?: string },
) {
  const result =
    options.agentId === undefined
      ? await (
          await import("../../state/openclaw-database-preflight.js")
        ).preflightOpenClawStateDatabasePath(databasePath)
      : await (
          await import("../../state/openclaw-agent-schema-inspection.js")
        ).preflightOpenClawAgentDatabasePath(databasePath, options.agentId);
  if (options.json) {
    writeRuntimeJson(defaultRuntime, result);
  } else {
    const detail = result.reason ?? result.issues[0]?.message;
    writeRuntimeStdout(
      defaultRuntime,
      `Database preflight: ${result.status} (found ${result.foundVersion ?? "unknown"}, target ${result.targetVersion}).${detail ? `\n${detail}` : ""}\nSee ${OPENCLAW_DATABASE_SCHEMA_DOCS_URL}.\n`,
    );
  }
  if (result.status === "incompatible" || result.status === "indeterminate") {
    defaultRuntime.exit(1);
  }
}

async function inspectDatabaseOwnership(databasePath: string) {
  const [{ readConfigSnapshotBeforeEngineSelection }, errors] = await Promise.all([
    import("../../config/io.factory.js"),
    import("../../config/io.invalid-config.js"),
  ]);
  const snapshot = await readConfigSnapshotBeforeEngineSelection(process.env, {
    isolateEnv: false,
  });
  const readFailed = errors.isConfigReadFailure(snapshot);
  if (readFailed || snapshot.issues.some((issue) => issue.errorCode === "CONFIG_SOURCE_INVALID")) {
    const { readBackupEngine } = await import("../../infra/database-engine/physical-store.js");
    // An intact native store can still report its claim during config recovery.
    if (!existsSync(databasePath) || readBackupEngine(databasePath).engine !== "sqlite") {
      throw readFailed
        ? errors.createConfigReadError(snapshot)
        : errors.createInvalidConfigError(
            snapshot.path,
            errors.formatInvalidConfigDetails(snapshot.issues),
          );
    }
  }
  const { inspectOpenClawStateOwnershipAtPath } =
    await import("../../state/openclaw-state-ownership.js");
  return { databasePath, ownership: inspectOpenClawStateOwnershipAtPath(databasePath) };
}

async function runDatabaseOwnership(
  options: DatabaseOutputOptions & { manager?: string },
): Promise<void> {
  try {
    const initialPath = path.resolve(resolveOpenClawStateSqlitePath(process.env));
    const managerId = options.manager;
    const { databasePath, ownership } =
      managerId === undefined
        ? await inspectDatabaseOwnership(initialPath)
        : {
            databasePath: initialPath,
            ownership: await (
              await import("../local-state-owner.js")
            ).runWithLocalStateOwner({
              method: "database.ownership.claim",
              params: { manager: managerId },
              target: initialPath,
              onForeignOwner: async () => {
                throw new Error(
                  "Cannot claim shared-state ownership while a Gateway or embedded agent is running. Stop the Gateway through the external supervisor and stop any embedded agents, then retry the ownership claim.",
                );
              },
              runLocal: async ({ env, assertCurrent }) => {
                const { claimOpenClawStateOwnership } =
                  await import("../../state/openclaw-state-ownership-operations.js");
                assertCurrent();
                return claimOpenClawStateOwnership(managerId, { path: initialPath, env });
              },
            }),
          };
    const status = ownership
      ? { status: "external" as const, ownership }
      : { status: "unowned" as const };
    if (options.json) {
      writeRuntimeJson(defaultRuntime, { databasePath, ...status });
      return;
    }
    const message =
      status.status === "external"
        ? `Shared state is externally owned by ${status.ownership.managerId}.`
        : "Shared state is not externally owned.";
    writeRuntimeStdout(defaultRuntime, `${message}\nSee ${OPENCLAW_DATABASE_SCHEMA_DOCS_URL}.\n`);
  } catch (error) {
    writeDatabaseError(error, options.json === true);
  }
}

export function registerDatabaseCommand(program: Command): void {
  const database = program
    .command("database")
    .description("Inspect database compatibility and manage ownership")
    .addHelpText("after", `\nDocs: ${OPENCLAW_DATABASE_SCHEMA_DOCS_URL}\n`);

  const migrationCapture = database
    .command("migration-capture")
    .description("Preserve exact offline or externally quiesced SQLite state for migration");
  migrationCapture
    .command("capabilities")
    .option("--json", "emit machine-readable JSON", false)
    .action(() =>
      writeRuntimeJson(defaultRuntime, {
        schema: "openclaw.database-migration-capture.capabilities.v1",
        protocol: 1,
        sourceEngine: "sqlite",
        profile: "exact-sqlite-migration",
        restoreTarget: "empty-staging-only",
        logicalPaths: "same-state-and-config-roots",
        externallyQuiesced: true,
      }),
    );
  migrationCapture
    .command("create")
    .option(
      "--base-archive <archive>",
      "fresh verified filesystem archive for the same stopped source (offline capture)",
    )
    .option(
      "--externally-quiesced",
      "capture from an existing host-held Gateway suspension without stopping it",
      false,
    )
    .option("--request-id <id>", "request ID of the existing non-drain suspension")
    .option("--suspension-id <id>", "existing ready suspension ID")
    .requiredOption(
      "--output <directory>",
      "new private capture directory outside the source roots",
    )
    .option("--json", "emit machine-readable JSON", false)
    .action(async (options) => {
      try {
        const { createDatabaseMigrationCapture } =
          await import("../../commands/database-migration-capture.js");
        const result = await createDatabaseMigrationCapture(options);
        if (options.json) {
          writeRuntimeJson(defaultRuntime, result);
        } else {
          writeRuntimeStdout(defaultRuntime, `Exact migration capture: ${result.manifestPath}\n`);
        }
      } catch (error) {
        writeDatabaseError(error, options.json === true);
      }
    });
  migrationCapture
    .command("restore")
    .argument("<capture>", "completed exact migration capture directory")
    .requiredOption("--target <directory>", "empty private staging directory outside live state")
    .requiredOption(
      "--manifest-sha256 <digest>",
      "manifest digest returned by the exact capture producer",
    )
    .option("--json", "emit machine-readable JSON", false)
    .action(async (capture, options) => {
      try {
        const { restoreDatabaseMigrationCapture } =
          await import("../../commands/database-migration-capture.js");
        const result = await restoreDatabaseMigrationCapture(defaultRuntime, {
          capture,
          target: options.target,
          manifestSha256: options.manifestSha256,
        });
        if (options.json) {
          writeRuntimeJson(defaultRuntime, result);
        } else {
          writeRuntimeStdout(
            defaultRuntime,
            `Exact migration restored to staging: ${result.targetPath}\n`,
          );
        }
      } catch (error) {
        writeDatabaseError(error, options.json === true);
      }
    });

  database
    .command("restore-session-dependencies")
    .description("Restore selected session skill and repository dependencies while offline")
    .requiredOption("--input <directory>", "sealed dependency bundle directory")
    .requiredOption("--sha256 <digest>", "SHA-256 of the selected request.json")
    .option("--json", "emit machine-readable JSON", false)
    .action(async (options) => {
      try {
        const { restoreSessionDependencies } =
          await import("../../commands/database-restore-session-dependencies.js");
        const result = await restoreSessionDependencies(options);
        if (options.json) {
          writeRuntimeJson(defaultRuntime, result);
        } else {
          writeRuntimeStdout(
            defaultRuntime,
            "Selected session dependencies restored; current credentials and permissions were preserved.\n",
          );
        }
      } catch (error) {
        writeDatabaseError(error, options.json === true);
      }
    });

  database
    .command("restore-migration-backup")
    .description("Restore a scoped migration backup's tables and schema version while offline")
    .argument("<backup>", "table-scoped pre-migration SQLite backup")
    .argument("<database>", "original SQLite database; undeclared tables are preserved")
    .option("--json", "emit machine-readable JSON", false)
    .action(async (backupPath, sourcePath, options) => {
      try {
        const { restoreDoctorMigrationBackup } =
          await import("../../commands/doctor-migration-backup-restore.js");
        const result = await restoreDoctorMigrationBackup({ sourcePath, backupPath });
        if (options.json) {
          writeRuntimeJson(defaultRuntime, result);
        } else {
          writeRuntimeStdout(defaultRuntime, `Restored scoped migration backup: ${backupPath}\n`);
        }
      } catch (error) {
        writeDatabaseError(error, options.json === true);
      }
    });

  database
    .command("preflight")
    .description("Compare one copied SQLite file with this release's state schema")
    .argument("<path>", "explicit copied SQLite database path")
    .option("--json", "emit machine-readable JSON", false)
    .action(runDatabasePreflight);

  database
    .command("preflight-agent")
    .description("Compare one copied agent SQLite file with this release's agent schema and owner")
    .argument("<path>", "explicit copied agent SQLite database path")
    .requiredOption("--agent-id <id>", "exact agent owner ID")
    .option("--json", "emit machine-readable JSON", false)
    .action(runDatabasePreflight);

  database
    .command("verify-preservation")
    .description(
      "Compare retained recovery captures without changing state or authorizing activation",
    )
    .argument("<original-manifest>", "sealed original recovery manifest")
    .argument("<candidate-manifest>", "sealed capture after migration")
    .requiredOption(
      "--original-sha256 <digest>",
      "original manifest digest recorded before migration",
    )
    .requiredOption("--candidate-sha256 <digest>", "candidate manifest digest")
    .option("--json", "emit machine-readable JSON", false)
    .action(async (originalPath, candidatePath, options) => {
      try {
        const ref = (manifestPath: string, manifestSha256: string) => ({
          manifestPath: path.resolve(manifestPath),
          directory: path.dirname(path.resolve(manifestPath)),
          manifestSha256,
        });
        const { inspectDoctorMigrationPreservation } =
          await import("../../commands/doctor-migration-preservation.js");
        const result = await inspectDoctorMigrationPreservation({
          original: ref(originalPath, options.originalSha256),
          candidate: ref(candidatePath, options.candidateSha256),
        });
        if (options.json) {
          writeRuntimeJson(defaultRuntime, result);
        } else {
          writeRuntimeStdout(
            defaultRuntime,
            `Migration preservation: ${result.status}; ${result.databases} databases, ${result.files} files. Inspection only.\n${result.warnings.join("\n")}\n`,
          );
        }
      } catch (error) {
        writeDatabaseError(error, options.json === true);
      }
    });

  const ownership = database.command("ownership").description("Inspect or claim write ownership");
  ownership
    .command("status")
    .description("Show durable shared-state write ownership")
    .option("--json", "emit machine-readable JSON", false)
    .action(runDatabaseOwnership);
  ownership
    .command("claim")
    .description("Claim shared-state writes for the active external supervisor")
    .requiredOption("--manager <id>", "stable external manager identifier")
    .option("--json", "emit machine-readable JSON", false)
    .action(runDatabaseOwnership);
  applyParentDefaultHelpAction(ownership);
  applyParentDefaultHelpAction(database);
}
