import "../test-utils/prepare-compiled-subprocesses.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { note } from "../../packages/terminal-core/src/note.js";
import { ensureSqliteLibrarySelected } from "../infra/bun-sqlite-library.js";
import * as engineInspection from "./doctor-database-engine-inspection.js";
import { noteDatabaseEngines } from "./doctor-database-engine.js";

vi.mock("../../packages/terminal-core/src/note.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../packages/terminal-core/src/note.js")>()),
  note: vi.fn(),
}));

vi.mock("../infra/bun-sqlite-library.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/bun-sqlite-library.js")>()),
  ensureSqliteLibrarySelected: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(note).mockClear();
  vi.spyOn(engineInspection, "inspectDoctorDatabaseEngines").mockResolvedValue({
    observed: {},
    stateRoots: [],
    discoveryFailed: false,
  });
  vi.mocked(ensureSqliteLibrarySelected).mockReturnValue({ source: "runtime" });
});

describe("Doctor database engines", () => {
  it("reports default SQLite store families without an experimental warning", async () => {
    const findings = await noteDatabaseEngines({});
    expect(note).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(
        "Shared state: default=sqlite, override=inherit, effective=sqlite (configured)",
      ),
      "Database engines",
    );
    expect(vi.mocked(note).mock.calls[0]?.[0]).not.toContain("experimental");
    expect(findings).toEqual([]);
  });

  it.each(["bundled", "env", "discovered"] as const)(
    "reports the %s SQLite library independently of Gateway service inspection",
    async (source) => {
      vi.mocked(ensureSqliteLibrarySelected).mockReturnValue({
        source,
        path: "/isolated/runtime/lib/libsqlite3.dylib",
        version: "3.53.4",
        extensionLoadingSupported: true,
      });
      await noteDatabaseEngines({});
      expect(note).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining(
          "SQLite (doctor process): /isolated/runtime/lib/libsqlite3.dylib (3.53.4, extension loading enabled)",
        ),
        "Database engines",
      );
    },
  );

  it("explains a SQLite override ignored by the current runtime", async () => {
    vi.mocked(ensureSqliteLibrarySelected).mockReturnValue({
      source: "runtime",
      ignoredOverride: "OPENCLAW_SQLITE_LIBRARY requires Bun on macOS",
    });
    await noteDatabaseEngines({});
    expect(note).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(
        "SQLite (doctor process): OPENCLAW_SQLITE_LIBRARY requires Bun on macOS; override ignored",
      ),
      "Database engines",
    );
  });

  it("reports inventory failures without exposing connection details or aborting Doctor", async () => {
    vi.mocked(engineInspection.inspectDoctorDatabaseEngines).mockResolvedValue({
      observed: {},
      stateRoots: [],
      discoveryFailed: true,
    });
    const findings = await noteDatabaseEngines({});
    expect(findings).toEqual([
      expect.objectContaining({
        message: "Database roots could not all be inspected.",
        fixHint: expect.stringContaining("rerun openclaw doctor"),
      }),
    ]);
    expect(String(vi.mocked(note).mock.calls[0]?.[0])).not.toContain("private-");
  });
});
