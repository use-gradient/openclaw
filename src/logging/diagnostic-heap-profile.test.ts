import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import recordedProfile from "./diagnostic-heap-profile.fixture.json" with { type: "json" };
import { sanitizeDiagnosticHeapProfile } from "./diagnostic-heap-profile.js";

describe("diagnostic heap profile sanitizer", () => {
  it("preserves the sanitized bytes of a recorded synthetic native profile", async () => {
    // Recorded on Node 26; only the fixture installation path was normalized.
    // Expected bytes came from the synchronous sanitizer before this change.
    const split = vi.spyOn(String.prototype, "split");
    const result = await sanitizeDiagnosticHeapProfile(
      recordedProfile.raw,
      recordedProfile.packageRoot,
      { ...recordedProfile.metadata, durationLimitReason: "collected-samples" },
    );
    expect(split).not.toHaveBeenCalledWith(path.sep);
    split.mockRestore();
    expect(JSON.stringify(result)).toBe(JSON.stringify(recordedProfile.sanitized));
  });
});
