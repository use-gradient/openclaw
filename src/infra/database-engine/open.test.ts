import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { openEngineStore } from "./open.js";

const schema = { id: "fixture", version: 1, sqlite: "CREATE TABLE fixture_rows (id TEXT)" };

describe("engine store opening", () => {
  it("opens the native SQLite store through its owner", () => {
    using anchor = new DatabaseSync(":memory:");
    const db = openEngineStore({
      anchor,
      schema,
      prepareAnchor: () => {},
      inspectSqlite: () => ({ hasExistingData: false, hasEngineAnchor: false }),
      openSqlite: () => anchor.exec(schema.sqlite),
    });
    expect(db).toBe(anchor);
    db.prepare("INSERT INTO fixture_rows VALUES (?)").run("native");
    expect(db.prepare("SELECT id FROM fixture_rows").all()).toEqual([{ id: "native" }]);
  });

  it("refuses a store anchored to an external engine", () => {
    using anchor = new DatabaseSync(":memory:");
    anchor.exec(
      "CREATE TABLE openclaw_engine_anchor (store_id TEXT, engine TEXT, schema TEXT); INSERT INTO openclaw_engine_anchor VALUES ('id', 'postgres', 'openclaw_fixture')",
    );
    expect(() =>
      openEngineStore({
        anchor,
        schema,
        prepareAnchor: () => {},
        inspectSqlite: () => ({ hasExistingData: true, hasEngineAnchor: true }),
        openSqlite: () => {
          throw new Error("Must not bootstrap SQLite");
        },
      }),
    ).toThrow("this build only supports SQLite");
  });
});
