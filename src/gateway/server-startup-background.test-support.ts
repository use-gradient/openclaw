import { beforeEach, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  scheduleRestartSentinelWake:
    vi.fn<typeof import("./server-restart-sentinel.js").scheduleRestartSentinelWake>(),
}));

export const restartSentinelMocks = mocks;

vi.mock("./server-restart-sentinel.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./server-restart-sentinel.js")>()),
  scheduleRestartSentinelWake: mocks.scheduleRestartSentinelWake,
}));

beforeEach(() => {
  mocks.scheduleRestartSentinelWake.mockClear();
});

// Post-attach orchestration keeps unrelated background discovery worker-free.
vi.mock("../agents/session-dirs.js", () => ({
  resolveAgentSessionDirs: vi.fn(async () => []),
}));

vi.mock("../sessions/session-state-events.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/session-state-events.js")>()),
  sweepSessionStateWatchNotices: vi.fn(),
}));
