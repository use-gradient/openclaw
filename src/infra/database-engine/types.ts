/** SQLite stores need no external connection input; the slot stays for call-site compatibility. */
export type DatabaseEngineInput = undefined;
export type DatabaseEngineId = "sqlite";
export type BackupEngine = { engine: "sqlite" };
export type DatabaseEngineFamily =
  | "state"
  | "agent"
  | "workboard"
  | "logbook"
  | "team-reports"
  | "quarantine"
  | "managed-update"
  | "package-activation";

export type DatabaseEngineSelection = Readonly<{
  effectiveEngines: Readonly<Record<DatabaseEngineFamily, DatabaseEngineId>>;
}>;
