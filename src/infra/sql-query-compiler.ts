const templateFragments = (fragments: TemplateStringsArray, _value: unknown) => fragments;
// Kysely retains these template arrays by identity; helper calls need no registration.
export const sqliteStringSetFragments = templateFragments`(SELECT value FROM json_each(${0}))`;
export const sqliteStringSetEntriesFragments = templateFragments`json_each(${0})`;
