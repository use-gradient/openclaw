import type { EngineConnection } from "../sql-connection.js";
import type { SearchSchema } from "./contract.js";
import { bindStoreSearch } from "./search.js";
import { admitSqliteMemoryVectorSearch } from "./sqlite-memory-vector-schema.js";
import { admitSqliteMemoryTextSearch } from "./sqlite-search-schema.js";

/** Register only at the owner's admission boundary; SQLite retains its existing derived lifecycle. */
export function admitStoreSearchExtension(
  db: EngineConnection,
  name: string,
  definition: SearchSchema,
) {
  if (name === "memory.vector") {
    admitSqliteMemoryVectorSearch(db, definition);
  }
  return bindStoreSearch(
    db,
    name === "memory.text" ? admitSqliteMemoryTextSearch(db, definition) : definition,
  );
}
