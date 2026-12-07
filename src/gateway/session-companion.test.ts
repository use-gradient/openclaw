import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetPreparedModelRuntimeSnapshotsForTest } from "../agents/prepared-model-runtime.test-support.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import type { SessionCompanionContextReader } from "./session-companion-context.js";
import { SessionCompanionAskError } from "./session-companion-errors.js";
import {
  companionRuntimeConfig,
  observeCompanionCleanup,
  publishCompanionRuntime,
  readCompanionSeed,
} from "./session-companion-runtime.test-support.js";
import { trimSessionCompanionExchanges } from "./session-companion-state.js";
import { createSessionCompanion } from "./session-companion.js";
import type { SessionObserverCompanionSnapshot } from "./session-observer-contract.js";

const runLoop = vi.hoisted(() =>
  vi.fn<(typeof import("../agents/run-shared/run-loop.js"))["runPreparedEmbeddedLoop"]>(),
);
// mock-isolation: Retain native companion/session preparation; stop before provider I/O.
vi.mock("../agents/run-shared/run-loop.js", () => ({
  runPreparedEmbeddedLoop: runLoop,
}));
let state: OpenClawTestState;
let cfg: ReturnType<typeof companionRuntimeConfig>;
let settleCleanup: () => Promise<void>;
const services = new Set<Companion>();
beforeEach(async () => {
  state = await createOpenClawTestState({
    label: "companion-behavior",
    env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" },
  });
  cfg = companionRuntimeConfig(
    {
      agents: { entries: { main: {}, work: {} } },
      plugins: { allow: [], slots: { memory: "none" } },
    },
    state.workspaceDir,
  );
  await publishCompanionRuntime(cfg, state.configPath);
  runLoop.mockReset();
  settleCleanup = observeCompanionCleanup();
});

const target = { agentId: "main", sessionKey: "agent:main:main", ownerId: "profile:alice" };
const answer = "Evidence says the build is green.";
type Companion = ReturnType<typeof createSessionCompanion>;
function readyContext(text: string | null = "seed question", sessionId = "session-1") {
  const messages = text === null ? [] : [{ role: "user" as const, text, ts: 1 }];
  return { kind: "ready" as const, context: { empty: text === null, messages, sessionId } };
}

function askRequest(
  question: string,
  overrides: Partial<Omit<Parameters<Companion["ask"]>[0], "question">> = {},
) {
  return { ...target, question, connId: "conn-1", ...overrides };
}

function createHarness(overrides?: {
  scheduler?: GatewayScheduler;
  currentSessionId?: () => string | undefined | Promise<string | undefined>;
  readContext?: () => ReturnType<SessionCompanionContextReader["read"]>;
  run?: () => Promise<string>;
  snapshot?: () => SessionObserverCompanionSnapshot;
}) {
  const currentSessionId = vi.fn(async () =>
    overrides?.currentSessionId ? await overrides.currentSessionId() : "session-1",
  );
  const readContext = vi.fn(overrides?.readContext ?? (async () => readyContext()));
  const seededHistory: Array<Awaited<ReturnType<typeof readCompanionSeed>>> = [];
  runLoop.mockReset().mockImplementation(async (_refresh, { runParams }) => {
    seededHistory.push(await readCompanionSeed(runParams.sessionTarget));
    const text = await (overrides?.run ?? (async () => answer))();
    return { meta: { durationMs: 1, finalAssistantVisibleText: text } };
  });
  const getCompanionSnapshot =
    overrides?.snapshot ??
    (() => ({
      agentId: "main",
      digest: {
        sessionKey: "agent:main:main",
        revision: 2,
        updatedAt: 10,
        headline: "Running tests",
        health: "on-track" as const,
      },
      notes: [{ sequence: 1, text: "Tool: read package.json" }],
    }));
  const service = createSessionCompanion({
    scheduler:
      overrides?.scheduler ?? createTestGatewayScheduler(createGatewaySchedulerClock(100).clock),
    contextReader: { currentSessionId, read: readContext },
    getConfig: () => cfg,
    sessionObserver: { getCompanionSnapshotAsync: async () => getCompanionSnapshot() },
  });
  services.add(service);
  return {
    readContext,
    run: runLoop,
    seededHistory,
    service,
    ask: (question: string, requestOverrides?: Parameters<typeof askRequest>[1]) =>
      service.ask(askRequest(question, requestOverrides)),
  };
}

function expectFailure(
  pending: ReturnType<Companion["ask"]>,
  reason: SessionCompanionAskError["reason"],
) {
  return expect(pending).rejects.toMatchObject({ reason });
}
function sourceAuthority(isCurrent: () => boolean) {
  return () => {
    if (!isCurrent()) {
      throw new SessionCompanionAskError("session-missing", "Side chat is unavailable.");
    }
  };
}
afterEach(async () => {
  vi.useRealTimers();
  for (const service of services) {
    service.dispose();
  }
  services.clear();
  await settleCleanup();
  vi.restoreAllMocks();
  runLoop.mockReset();
  await resetPreparedModelRuntimeSnapshotsForTest();
  await state.cleanup();
});

it("drops context when read authority changes during preparation", async () => {
  let authorized = true;
  const harness = createHarness({
    readContext: async () => {
      authorized = false;
      return readyContext("private context");
    },
  });

  await expectFailure(
    harness.ask("What changed?", { assertSourceCurrent: sourceAuthority(() => authorized) }),
    "session-missing",
  );
  expect(harness.run).not.toHaveBeenCalled();
});

it("reports a missing selected session before model execution", async () => {
  const missing = createHarness({
    currentSessionId: () => undefined,
    readContext: async () => ({ kind: "missing" }),
  });
  const missingError = await missing.ask("What happened?").catch((error: unknown) => error);
  expect(missingError).toBeInstanceOf(SessionCompanionAskError);
  expect((missingError as SessionCompanionAskError).reason).toBe("session-missing");
  expect(missing.run).not.toHaveBeenCalled();
});

it("caps replay by exchange count and UTF-8 bytes", () => {
  const exchanges = Array.from({ length: 30 }, (_, index) => ({
    question: `${index}:${"🦞".repeat(400)}`,
    answer: "🦀".repeat(1200),
    ts: index,
  }));
  trimSessionCompanionExchanges(exchanges);
  expect(exchanges.length).toBeLessThanOrEqual(24);
  expect(exchanges.at(-1)?.ts).toBe(29);
  expect(
    exchanges.reduce(
      (bytes, exchange) =>
        bytes +
        Buffer.byteLength(exchange.question, "utf8") +
        Buffer.byteLength(exchange.answer, "utf8"),
      0,
    ),
  ).toBeLessThanOrEqual(48 * 1024);
});
