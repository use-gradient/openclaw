import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { isMissingPluginStateTableError } from "./plugin-state-store.database.js";

describe("missing plugin state table", () => {
  it("recognizes SQLite's missing table error", () => {
    const db = new DatabaseSync(":memory:");
    try {
      let failure: unknown;
      try {
        db.prepare("SELECT * FROM plugin_state_entries").all();
      } catch (error) {
        failure = error;
      }
      expect(isMissingPluginStateTableError(failure)).toBe(true);
    } finally {
      db.close();
    }
  });
});
