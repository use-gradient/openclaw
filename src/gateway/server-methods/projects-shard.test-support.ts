import { expect } from "vitest";
import type { invokeProjectMethod } from "./projects.test-support.js";

export const projectConfig = (workspace: string) => ({
  agents: { entries: { main: { workspace } } },
});

export function expectProjectListingChanged(
  result: Awaited<ReturnType<typeof invokeProjectMethod>>,
) {
  expect(result).toMatchObject({
    ok: false,
    error: {
      code: "UNAVAILABLE",
      message: "Projects changed while loading. Try again.",
      retryable: true,
    },
  });
  expect(result?.payload).toBeUndefined();
}
