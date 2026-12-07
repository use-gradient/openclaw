import { beforeEach, describe, vi } from "vitest";
import type { RunCliAgentParams } from "../agents/cli-runner/types.js";
import { ProviderAuthError } from "../agents/model-auth-runtime-shared.js";
import type { RunEmbeddedAgentInternalParams } from "../agents/run-shared/run/internal-params.js";
import "../agents/model-fallback-runner.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { sessionCompanionHandlers } from "./session-companion-rpc.js";
import { createSessionCompanion } from "./session-companion.js";

const runEmbeddedAgent = vi.hoisted(() =>
  vi.fn<(params: RunEmbeddedAgentInternalParams) => Promise<ReturnType<typeof completion>>>(),
);

const resolveModelAsync = vi.hoisted(() => vi.fn());
const resolveApiKeyForProviderCore = vi.hoisted(() => vi.fn());
const resolveSelection = vi.hoisted(() =>
  vi.fn(
    (_params: { modelRef?: string }) =>
      ({ provider: "test", modelId: "model-a" }) as { provider: string; modelId: string },
  ),
);
const { prepareCliRunContext, executePreparedCliRun } = vi.hoisted(() => ({
  prepareCliRunContext: vi.fn(async (params: RunCliAgentParams) => ({
    params,
    preparedBackend: {},
  })),
  executePreparedCliRun: vi.fn(async () => ({ text: "The session is fixing a bug." })),
}));

const { appendMessage, admitWrite, removeSession } = vi.hoisted(() => ({
  appendMessage: vi.fn<(message: unknown) => Promise<string | undefined>>(),
  admitWrite: vi.fn<(manager: unknown, write: () => void | Promise<void>) => Promise<void>>(),
  removeSession:
    vi.fn<
      (typeof import("../agents/internal-session-effects.js"))["removeInternalSessionEffectsSession"]
    >(),
}));

const preparedTarget = {
  agentId: "main",
  sessionId: "companion-run",
  sessionKey: "agent:main:internal:companion-run",
  storePath: "/synthetic/companion/openclaw-agent.sqlite",
  sessionEntry: {
    sessionId: "companion-run",
    updatedAt: 0,
    lifecycleRevision: "companion-lifecycle",
    activeWriterRunId: undefined,
  },
};

vi.mock("../agents/embedded-agent.js", () => ({ runEmbeddedAgent }));
vi.mock("../agents/run-shared/model.js", () => ({ resolveModelAsync }));
vi.mock("../agents/sessions/session-manager-write-admission.js", () => ({
  withSessionManagerWrite: admitWrite,
}));
vi.mock("../agents/internal-session-effects.js", () => ({
  prepareInternalSessionEffectsSession: async () => preparedTarget,
  removeInternalSessionEffectsSession: removeSession,
}));
vi.mock("../agents/sessions/index.js", () => ({
  SessionManager: {
    openAsync: async () => ({
      appendMessageAsync: appendMessage,
      getSessionTarget: () => preparedTarget,
    }),
  },
}));
// mock-isolation: Keep synthetic companion selection independent of installed providers and auth state.
vi.mock("../agents/simple-completion-selection.js", () => ({
  resolveSimpleCompletionSelectionForAgent: resolveSelection,
}));
vi.mock("../agents/cli-runner/prepare.runtime.js", () => ({ prepareCliRunContext }));
vi.mock("../agents/cli-runner/execute.runtime.js", () => ({ executePreparedCliRun }));
vi.mock("../agents/model-auth-provider.js", () => ({ resolveApiKeyForProviderCore }));

const completion = (text = "The session is reading a file.") => ({
  meta: { durationMs: 1, finalAssistantVisibleText: text },
});

const question = {
  agentId: "main",
  sessionKey: "agent:main:main",
  question: "What is it doing?",
  connId: "conn-1",
  ownerId: "shared",
};

async function invokeAsk(
  companion: ReturnType<typeof createSessionCompanion>,
  params: Record<string, unknown>,
  connId: string,
  cfg: OpenClawConfig = {},
  getCommittedRuntimeConfig?: () => OpenClawConfig,
) {
  const respond = vi.fn();
  await sessionCompanionHandlers["sessions.companion.ask"]!({
    params: { sessionKey: question.sessionKey, ...params },
    client: { connId },
    context: {
      sessionCompanion: companion,
      getRuntimeConfig: () => cfg,
      getCommittedRuntimeConfig,
      loadGatewayModelCatalog: async () => [],
    },
    respond,
  } as never);
  return respond;
}

describe("session companion embedded invocation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveSelection.mockReset().mockReturnValue({ provider: "test", modelId: "model-a" });
    executePreparedCliRun.mockReset().mockResolvedValue({ text: "The session is fixing a bug." });
    resolveApiKeyForProviderCore
      .mockReset()
      .mockRejectedValue(
        new ProviderAuthError("missing-provider-auth", "anthropic", "No API key found"),
      );
    resolveModelAsync.mockReset().mockResolvedValue({ model: { input: ["text", "image"] } });
    appendMessage.mockReset().mockResolvedValue("seed-entry");
    admitWrite.mockReset().mockImplementation(async (_manager, write) => write());
    removeSession.mockResolvedValue(undefined);
    runEmbeddedAgent.mockReset().mockResolvedValue(completion("The session is reading a file."));
  });
});
