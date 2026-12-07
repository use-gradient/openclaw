import type { DatabaseSync } from "node:sqlite";
import {
  expressionBuilder,
  sql,
  type AliasableExpression,
  type Expression,
  type RawBuilder,
  type ShallowDehydrateObject,
  type Simplify,
  type SqlBool,
} from "kysely";
import {
  jsonArrayFrom as sqliteJsonArrayFrom,
  jsonObjectFrom as sqliteJsonObjectFrom,
} from "kysely/helpers/sqlite";
import {
  readJsonPredicateScalar,
  type JsonPredicateToken,
} from "../../state/json-predicate-fields.js";
import { getNodeSqliteKysely } from "../kysely-sync.js";
import { isPostgresSqlConnection } from "../sql-connection.js";

/** Project caller-selected rows as JSON text, retaining their explicit order. */
export function jsonArrayFrom<O>(
  _db: DatabaseSync,
  rows: Parameters<typeof sqliteJsonArrayFrom<O>>[0],
  _orderBy: readonly (keyof O & string)[],
): RawBuilder<Simplify<ShallowDehydrateObject<O>>[]> {
  return sqliteJsonArrayFrom(rows);
}

/** Project at most one caller-selected row, preserving SQL NULL when absent. */
export function jsonObjectFrom<O>(
  db: DatabaseSync,
  row: Parameters<typeof sqliteJsonObjectFrom<O>>[0],
): RawBuilder<Simplify<ShallowDehydrateObject<O>> | null> {
  return isPostgresSqlConnection(db)
    ? /* kysely-allow-raw: Engine-owned row-to-JSON projection. */ sql<Simplify<
        ShallowDehydrateObject<O>
      > | null>`(select row_to_json(obj)::text from ${row} as obj)`
    : sqliteJsonObjectFrom(row);
}

export function jsonArrayValue(
  db: DatabaseSync,
  values: readonly Expression<unknown>[],
): RawBuilder<string> {
  return /* kysely-allow-raw: Engine-owned JSON tuple construction. */ sql<string>`${sql.raw(isPostgresSqlConnection(db) ? "json_build_array" : "json_array")}(${sql.join(values)})`;
}

export function jsonObjectValue(
  db: DatabaseSync,
  fields: Readonly<Record<string, Expression<unknown>>>,
) {
  return /* kysely-allow-raw: Engine-owned typed JSON object construction. */ sql<string>`${sql.raw(isPostgresSqlConnection(db) ? "json_build_object" : "json_object")}(${sql.join(Object.entries(fields).flatMap(([key, value]) => [sql.lit(key), value]))})`;
}

/** Parse serialized JSON while retaining its native type in JSON value arguments. */
export function jsonValue(
  db: DatabaseSync,
  value: Expression<string | null>,
): RawBuilder<string | null> {
  return isPostgresSqlConnection(db)
    ? /* kysely-allow-raw: PG16 needs an explicit cast for bound JSON text. */ sql<
        string | null
      >`${value}::json`
    : /* kysely-allow-raw: JSON1 value arguments need the parsed JSON subtype. */ sql<
        string | null
      >`json(${value})`;
}

/** JSON-valued inputs remain JSON instead of becoming quoted strings. */
export function jsonOrderedArray(
  db: DatabaseSync,
  value: Expression<string>,
  orderBy: readonly Expression<unknown>[],
  // Use "not-null" only when every ORDER BY key is NOT NULL in the canonical schema;
  // null placement is then irrelevant, and plain ASC matches the PG-native NOT NULL index ordering.
  nullOrder: "first" | "not-null" = "first",
): AliasableExpression<string> {
  const postgres = isPostgresSqlConnection(db);
  let aggregate = expressionBuilder().fn.agg<string>(postgres ? "json_agg" : "json_group_array", [
    value,
  ]);
  for (const key of orderBy) {
    aggregate = aggregate.orderBy(key, (order) =>
      nullOrder === "first" ? order.asc().nullsFirst() : order.asc(),
    );
  }
  return postgres
    ? /* kysely-allow-raw: JSON aggregates cross the driver as text, including empty arrays. */ sql<string>`coalesce(${aggregate}::text, '[]')`
    : aggregate;
}

/** Expand a caller-owned string map without changing JSON values into quoted text. */
export function jsonObjectTextEntries(db: DatabaseSync, value: string) {
  /* kysely-allow-raw: PostgreSQL requires a typed JSON input. */
  const postgres = isPostgresSqlConnection(db);
  return getNodeSqliteKysely(db).fn<{ key: string; value: string }>(
    postgres ? "json_each_text" : "json_each",
    [postgres ? sql`${value}::json` : sql.val(value)],
  );
}

/** Read a string from a caller-owned JSON tuple. */
export function jsonArrayTextElement(
  db: DatabaseSync,
  value: Expression<string | null>,
  index: number,
) {
  /* kysely-allow-raw: PostgreSQL requires a typed JSON input. */
  return isPostgresSqlConnection(db)
    ? getNodeSqliteKysely(db).fn<string>("json_extract_path_text", [
        sql`${value}::json`,
        sql.val(String(index)),
      ])
    : getNodeSqliteKysely(db).fn<string>("json_extract", [value, sql.val(`$[${index}]`)]);
}

function jsonKeyPath(key: string): string {
  return `$.${/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key) ? key : JSON.stringify(key)}`;
}

export function jsonExtractText(
  db: DatabaseSync,
  value: Expression<string | null>,
  key: string,
): AliasableExpression<string | null> {
  const eb = expressionBuilder();
  /* kysely-allow-raw: Engine-owned JSON scalar projection. */
  return isPostgresSqlConnection(db)
    ? eb.fn<string | null>("json_extract_path_text", [sql`${value}::json`, eb.val(key)])
    : eb.fn<string | null>("json_extract", [value, eb.val(jsonKeyPath(key))]);
}

export function jsonRemoveKey(
  _db: DatabaseSync,
  value: Expression<string | null>,
  key: string,
): AliasableExpression<string | null> {
  return expressionBuilder().fn<string | null>("json_remove", [
    value,
    expressionBuilder().val(jsonKeyPath(key)),
  ]);
}

/** SQLite JSON paths at these boundaries name object keys, including nested keys. */
function objectPath(path: Expression<string>) {
  /* kysely-allow-raw: Translate a bound object-member path, never SQL source. */
  return sql`string_to_array(substr(${path}, 3), '.')`;
}

export function jsonPathValue<T = string | null>(
  _db: DatabaseSync,
  value: Expression<unknown>,
  path: Expression<string>,
  _kind: "text" | "number" | "json" = "text",
): RawBuilder<T> {
  return /* kysely-allow-raw: Preserve the caller's SQLite path binding and SQL text. */ sql<T>`json_extract(${value}, ${path})`;
}

export function jsonValid(db: DatabaseSync, value: Expression<unknown>) {
  return isPostgresSqlConnection(db)
    ? /* kysely-allow-raw: PostgreSQL 16+ validates JSON without raising a parse error. */ sql`pg_input_is_valid(${value}, 'json')`
    : /* kysely-allow-raw: Keep SQLite validation unchanged. */ sql`json_valid(${value})`;
}

export function jsonType(db: DatabaseSync, value: Expression<unknown>, path?: Expression<string>) {
  // SQLite must classify the member directly; extracting first reparses scalar strings.
  const argument = path
    ? isPostgresSqlConnection(db)
      ? /* kysely-allow-raw: Engine-owned object-member path preserves native JSON types. */ sql`(${value}::jsonb #> ${objectPath(path)})`
      : sql`${value}, ${path}`
    : value;
  return isPostgresSqlConnection(db)
    ? /* kysely-allow-raw: Engine-owned JSON value classification. */ sql<string>`jsonb_typeof(${argument}::jsonb)`
    : /* kysely-allow-raw: Engine-owned JSON value classification. */ sql<string>`json_type(${argument})`;
}

export function jsonRemovePaths(
  _db: DatabaseSync,
  value: Expression<unknown>,
  paths: readonly Expression<string>[],
): RawBuilder<string> {
  return /* kysely-allow-raw: Keep SQLite's multi-path removal and bindings unchanged. */ sql<string>`json_remove(${value}, ${sql.join(paths)})`;
}

/** Set text/null, or a JSON-producing expression when json is true. */
export function jsonSetPath(
  _db: DatabaseSync,
  value: Expression<unknown>,
  path: Expression<string>,
  replacement: Expression<string | null>,
  _json = false,
): RawBuilder<string> {
  return /* kysely-allow-raw: Preserve SQLite's JSON subtype at the call site. */ sql<string>`json_set(${value}, ${path}, ${replacement})`;
}

export function jsonArrayElements(db: DatabaseSync, value: Expression<unknown>) {
  return /* kysely-allow-raw: Both table functions expose a value column. */ sql`${sql.raw(isPostgresSqlConnection(db) ? "jsonb_array_elements" : "json_each")}(${value}${sql.raw(isPostgresSqlConnection(db) ? "::jsonb" : "")})`;
}

export function jsonPickObject(
  db: DatabaseSync,
  value: Expression<unknown>,
  keys: readonly string[],
): RawBuilder<string> {
  return isPostgresSqlConnection(db)
    ? /* kysely-allow-raw: Keep only selected object members, preserving missing versus null. */ sql<string>`(SELECT coalesce(jsonb_object_agg(key, value), '{}'::jsonb)::text
        FROM jsonb_each(CASE WHEN jsonb_typeof(${value}::jsonb) = 'object' THEN ${value}::jsonb ELSE '{}'::jsonb END)
        WHERE key IN (${sql.join(keys)}))`
    : /* kysely-allow-raw: Preserve native member order and duplicate keys in SQLite. */ sql<string>`(SELECT json_group_object(key, CASE type
    WHEN 'object' THEN json(value) WHEN 'array' THEN json(value)
    WHEN 'true' THEN json('true') WHEN 'false' THEN json('false')
    ELSE value END) FROM json_each(${value}) WHERE key IN (${sql.join(keys)}))`;
}

type JsonFieldSelection = { readonly [key: string]: true | JsonFieldSelection };
type JsonFieldRow = { key: string; value: unknown; type: string; ordinality: number };

/** Whether native JSON field access can decode this value without losing escaped code units. */
export function jsonNativeFieldsValid(
  db: DatabaseSync,
  value: Expression<unknown>,
): RawBuilder<SqlBool> {
  return isPostgresSqlConnection(db)
    ? /* kysely-allow-raw: jsonb validation rejects escaped NUL and unmatched surrogates before native field access. */ sql<SqlBool>`coalesce(pg_input_is_valid(${value}, 'jsonb'), false)`
    : /* kysely-allow-raw: SQLite field access has the same validity/depth boundary as json_valid. */ sql<SqlBool>`coalesce(json_valid(${value}), 0)`;
}

/**
 * Compact native JSON for the lexical scanner, preserving duplicate member order.
 * Malformed/deep input and PostgreSQL values with undecodable escapes retain raw
 * text. SQLite also retains escaped NULs because JSON aggregation truncates member
 * names at NUL. Callers select tokens with scanJsonObjectFields, never hydrate the
 * returned document.
 */
export function jsonObjectFieldsForScan(
  _db: DatabaseSync,
  value: Expression<string>,
  fields: JsonFieldSelection,
): RawBuilder<string> {
  const eb = expressionBuilder<Record<string, JsonFieldRow>, string>();
  const projectSqlite = (
    input: Expression<unknown>,
    selected: JsonFieldSelection,
    depth: number,
  ): RawBuilder<unknown> => {
    const alias = `sqlite_field_${depth}`;
    const key = eb.ref(`${alias}.key`);
    const member = eb.ref(`${alias}.value`);
    const memberType = eb.ref(`${alias}.type`);
    const entries = eb.fn<JsonFieldRow>("json_each", [input]).as(alias);
    const nested = Object.entries(selected).filter(
      (entry): entry is [string, JsonFieldSelection] => entry[1] !== true,
    );
    // JSON1 scalars lose their subtype through json_each; restore containers and exact booleans.
    const retained = /* kysely-allow-raw: Preserve JSON-valued selected members through aggregation. */ sql`CASE ${memberType}
      WHEN 'object' THEN json(${member}) WHEN 'array' THEN json(${member})
      WHEN 'true' THEN json('true') WHEN 'false' THEN json('false') ELSE ${member} END`;
    const projected =
      nested.length === 0
        ? retained
        : sql`CASE ${sql.join(
            nested.map(
              ([name, children]) =>
                sql`WHEN ${key} = ${sql.lit(name)} AND ${memberType} = 'object'
          THEN json(${projectSqlite(member, children, depth + 1)})`,
            ),
            sql` `,
          )} ELSE ${retained} END`;
    return /* kysely-allow-raw: Native JSON1 enumeration retains duplicate member order without returning bodies. */ sql`(SELECT json_group_object(${key}, ${projected})
      FROM ${entries}
      WHERE ${key} IN (${sql.join(Object.keys(selected).map((name) => sql.lit(name)))}))`;
  };
  return /* kysely-allow-raw: CASE preserves malformed/deep input and raw NUL member labels for the scanner. */ sql<string>`CASE WHEN json_valid(${value}) AND instr(${value}, ${String.raw`\u0000`}) = 0 THEN
    CASE WHEN json_type(${value}) = 'object' THEN ${projectSqlite(value, fields, 0)} ELSE ${value} END
    ELSE ${value} END`;
}

/** First-member string lookup, used only as a native candidate filter; exceptional text needs the scanner. */
export function jsonFirstStringValue(
  _db: DatabaseSync,
  value: Expression<string>,
  keys: readonly string[],
): RawBuilder<string | null> {
  const path = keys.reduce(
    (prefix, key) =>
      `${prefix}.${/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key) ? key : JSON.stringify(key)}`,
    "$",
  );
  return /* kysely-allow-raw: nested CASE retains SQLite first-key and malformed/deep-input behavior. */ sql<
    string | null
  >`CASE WHEN json_valid(${value}) THEN CASE WHEN json_type(${value}, ${sql.lit(path)}) = 'text' THEN json_extract(${value}, ${sql.lit(path)}) END END`;
}

/** Last-member string lookup matching JSON.parse; exceptional input remains caller-owned. */
export function jsonLastStringValue(
  db: DatabaseSync,
  value: Expression<string>,
  keys: readonly string[],
): RawBuilder<string | null> {
  let selected: RawBuilder<unknown>;
  const dbQuery = getNodeSqliteKysely(db);
  let object: Expression<unknown> = value;
  for (const [index, key] of keys.entries()) {
    const last = index === keys.length - 1;
    // JSON1 enumerates duplicates; descending IDs select JSON.parse's final member.
    const entries = dbQuery.fn<JsonFieldRow & { id: number }>("json_each", [object]).as("member");
    object = dbQuery
      .selectFrom(entries)
      .select((eb) =>
        eb
          .case()
          .when("member.type", "=", last ? "text" : "object")
          .then(eb.ref("member.value"))
          .else(last ? null : "{}")
          .end()
          .as("value"),
      )
      .where("member.key", "=", key)
      .orderBy("member.id", "desc")
      .limit(1);
  }
  selected = sql`${object}`;
  return /* kysely-allow-raw: Fence native field access; callers hydrate exceptional input. */ sql<
    string | null
  >`CASE WHEN ${jsonNativeFieldsValid(db, value)} THEN ${selected} END`;
}

/** Enumerate every string-valued object member, including duplicate keys. */
export function jsonObjectStringEntries(
  db: DatabaseSync,
  value: Expression<string>,
): RawBuilder<{ key: string; value: string }> {
  return isPostgresSqlConnection(db)
    ? /* kysely-allow-raw: JSON enumeration preserves duplicates; CASE fences undecodable input. */ sql<{
        key: string;
        value: string;
      }>`(SELECT key, value #>> '{}' AS value FROM json_each(CASE WHEN ${jsonNativeFieldsValid(db, value)} THEN CASE WHEN json_typeof(${value}::json) = 'object' THEN ${value}::json ELSE '{}'::json END ELSE '{}'::json END) WHERE json_typeof(value) = 'string')`
    : /* kysely-allow-raw: SQLite json_each exposes decoded string values. */ sql<{
        key: string;
        value: string;
      }>`(SELECT key, value FROM json_each(CASE WHEN json_valid(${value}) THEN ${value} ELSE '{}' END) WHERE type = 'text')`;
}

/** Decode one extracted JSON1 value without constructing unrelated object fields. */
export function jsonScannedValue(
  token: JsonPredicateToken | undefined,
  affinity?: "numeric",
): unknown {
  if (!token) {
    return null;
  }
  if (token.kind === "object" || token.kind === "array") {
    return JSON.parse(token.text);
  }
  const value = readJsonPredicateScalar(token);
  if (affinity === "numeric" && typeof value === "string") {
    // Column comparisons apply numeric affinity to a complete decimal token; SQLite stops at NUL.
    const nul = value.indexOf("\0");
    const numeric = nul < 0 ? value : value.slice(0, nul);
    if (
      /^[\t\n\v\f\r ]*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[\t\n\v\f\r ]*$/u.test(numeric)
    ) {
      return Number(numeric);
    }
  }
  // SQLite exposes each unpaired surrogate as three replacement characters through UTF-8.
  return typeof value === "string"
    ? value.replace(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
        "\uFFFD\uFFFD\uFFFD",
      )
    : typeof value === "boolean"
      ? Number(value)
      : value;
}
