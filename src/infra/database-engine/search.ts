import type { SearchSchema, SearchStore, StoreSearchCapabilities } from "./contract.js";
import { bindSqliteFullText } from "./sqlite-full-text.js";
import { bindSqliteVectorCapability } from "./sqlite-vector.js";
export type { SearchSchema, SearchStore, StoreSearchCapabilities } from "./contract.js";

/** @experimental Bind once alongside the owner's admission, using its declared indexes. */
export function bindStoreSearch(store: SearchStore, schema: SearchSchema): StoreSearchCapabilities {
  const sqlite = "databasePath" in store ? undefined : store;
  const databasePath = "databasePath" in store ? store.databasePath : (sqlite?.location() ?? "");
  const token = {};
  const bindIndexes = <Definition>(definitions: Record<string, Definition> = {}) =>
    Object.fromEntries(
      Object.entries(definitions).map(([name, definition]) => [
        name,
        { ...definition, store: token },
      ]),
    );
  return {
    fullText: bindSqliteFullText(token, sqlite),
    vector: bindSqliteVectorCapability({ store: token, databasePath }, sqlite),
    text: bindIndexes(schema.text),
    vectors: bindIndexes(schema.vector),
    diagnostics: [],
  };
}
