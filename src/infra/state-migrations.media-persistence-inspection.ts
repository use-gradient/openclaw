import { MEDIA_ROWS_MIGRATION_META_KEY } from "../state/openclaw-agent-db-contract.js";
import type { DB as OpenClawAgentKyselyDatabase } from "../state/openclaw-agent-db.generated.js";
import { executeSqliteQueryTakeFirstSync, getNodeSqliteKysely } from "./kysely-sync.js";
import type { EngineConnection } from "./sql-connection.js";

export function hasMediaRowsMigrationReceipt(database: EngineConnection): boolean {
  const db = getNodeSqliteKysely<Pick<OpenClawAgentKyselyDatabase, "schema_meta">>(database);
  return Boolean(
    executeSqliteQueryTakeFirstSync(
      database,
      db
        .selectFrom("schema_meta")
        .select("schema_version")
        .where("meta_key", "=", MEDIA_ROWS_MIGRATION_META_KEY),
    ),
  );
}
