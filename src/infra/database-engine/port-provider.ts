import type { DatabaseSync } from "node:sqlite";
import { getAdmittedSqliteSchemaFacts, admitSqliteSchema } from "../sqlite-schema-facts.js";
import { agentPortProvider } from "./agent-port.js";
import { logbookPortProvider } from "./logbook-port.js";
import { DatabasePortDataError, type DatabasePortProvider } from "./port-descriptor.js";
import { statePortProvider } from "./state-port.js";
import { teamReportsPortProvider } from "./team-reports-port.js";
import { workboardPortProvider } from "./workboard-port.js";

/** The only registration point for database store families. */
export const databasePortProviders: readonly DatabasePortProvider[] = [
  workboardPortProvider,
  statePortProvider,
  agentPortProvider,
  logbookPortProvider,
  teamReportsPortProvider,
];

export function requireDatabasePortProvider(id: string) {
  const provider = databasePortProviders.find((entry) => entry.id === id);
  if (!provider) {
    throw new DatabasePortDataError(
      `Unknown database family; supported families: ${databasePortProviders.map((entry) => entry.id).join(", ")}`,
    );
  }
  return provider;
}

export function sqliteDatabasePortProvider(db: DatabaseSync) {
  admitSqliteSchema(db);
  const tables = getAdmittedSqliteSchemaFacts(db)!.tables;
  const matches = databasePortProviders.filter((provider) => provider.matchesSqlite(tables));
  if (matches.length !== 1) {
    throw new DatabasePortDataError(
      `Unclassified SQLite store; supported families: ${databasePortProviders.map((entry) => entry.id).join(", ")}`,
    );
  }
  return matches[0]!;
}
