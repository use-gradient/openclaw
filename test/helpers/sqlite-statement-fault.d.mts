export function installSqliteStatementFaults(
  sqlite: typeof import("node:sqlite"),
  enabled: Int32Array,
  rules: readonly ({ pattern: string; flags: string } & (
    | { name: string; sql: string }
    | { exitOnMatch: number }
  ))[],
  exit?: () => void,
): () => void;
