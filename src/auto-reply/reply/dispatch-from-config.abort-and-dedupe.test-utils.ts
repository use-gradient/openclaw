// Imported by a dispatch-from-config entrypoint to keep its mocked suite in one Vitest module graph.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { readAgentRunTerminalOutcome } from "../../channels/turn/agent-run-terminal-outcome.js";
import type { OpenClawConfig } from "../../config/config.js";
import { createApprovalNativeRouteReporter } from "../../infra/approval-native-route-coordinator.js";
import { settleReplyDispatcher } from "../dispatch-dispatcher.js";
import type { MsgContext } from "../templating.js";
import type { GetReplyOptions, ReplyPayload } from "../types.js";
import { createPluginBindingRecord } from "./conversation-binding.test-fixtures.js";
import {
  DispatchReplyOperationAbortedError,
  runWithDispatchAbortSignal,
} from "./dispatch-from-config.abort.js";
import { sendPolicySessionEntry } from "./dispatch-from-config.session-fixtures.test-support.js";
import {
  createDispatcher,
  emptyConfig,
  hookMocks,
  internalHookMocks,
  mockPluginBinding,
  mocks,
  replyMediaPathMocks,
  sessionBindingMocks,
  sessionStoreMocks,
  transcriptMocks,
  ttsMocks,
} from "./dispatch-from-config.shared.test-harness.js";
import {
  dispatchReplyFromConfig,
  setNoAbort,
  firstMockCall,
  firstMockArg,
  firstToolResultPayload,
  firstFinalReplyPayload,
  installThreadingTestPlugin,
  dispatchTwiceWithFreshDispatchers,
  globalBeforeAll0,
  describe0BeforeEach0,
  createMessageToolOnlyDispatchArgs,
} from "./dispatch-from-config.test-support.js";
import { withDispatchProcessedOutcomeSink } from "./dispatch-processed-outcome.js";
import type { InternalGetReplyFromConfig } from "./get-reply.types.js";
import { buildTestCtx } from "./test-ctx.js";

const FAST_ABORT_SESSION_MODEL = Object.freeze({
  providerOverride: "anthropic",
  modelOverride: "claude-opus-4-6-20260205",
  modelOverrideRouteResolution: "resolved" as const,
  thinkingLevel: "high" as const,
});

type NativeApprovalTestChannel = "discord" | "signal";

function createNativeApprovalTestConfig(channel: NativeApprovalTestChannel): OpenClawConfig {
  return channel === "discord"
    ? ({
        channels: {
          discord: {
            enabled: true,
            execApprovals: { enabled: true, approvers: ["123"] },
          },
        },
      } as OpenClawConfig)
    : ({
        channels: { signal: { enabled: true } },
        approvals: { exec: { enabled: true } },
      } as OpenClawConfig);
}

function createNativeApprovalReplyResolver(channel: NativeApprovalTestChannel) {
  return vi.fn(async (_ctx: MsgContext, options?: GetReplyOptions) => {
    await options?.onToolResult?.({
      text: "Approval required.",
      channelData: {
        execApproval: {
          approvalId: "12345678-1234-1234-1234-123456789012",
          approvalSlug: "12345678",
          ...(channel === "signal"
            ? { approvalKind: "exec" as const, sessionKey: "agent:main:signal:+15551230000" }
            : {}),
          allowedDecisions: ["allow-once", "allow-always", "deny"],
        },
      },
    });
    return { text: "done" } as ReplyPayload;
  });
}

beforeAll(globalBeforeAll0);

describe("dispatchReplyFromConfig", () => {
  beforeEach(describe0BeforeEach0);

  it("does not start dispatch work when the caller already aborted", async () => {
    const abort = new AbortController();
    const run = vi.fn();
    const onWorkStarted = vi.fn();
    abort.abort();

    await expect(
      runWithDispatchAbortSignal(abort.signal, run, onWorkStarted),
    ).rejects.toBeInstanceOf(DispatchReplyOperationAbortedError);
    expect(run).not.toHaveBeenCalled();
    expect(onWorkStarted).not.toHaveBeenCalled();
  });

  it("delivers plan status when verbose overrides preview suppression", async () => {
    setNoAbort();
    sessionStoreMocks.currentEntry = {
      verboseLevel: "on",
    };
    const cfg = emptyConfig;
    const dispatcher = createDispatcher();
    const ctx = buildTestCtx({
      Provider: "telegram",
      ChatType: "direct",
      SessionKey: "agent:main:main",
    });

    const replyResolver = async (
      _ctx: MsgContext,
      opts?: GetReplyOptions,
      _cfg?: OpenClawConfig,
    ) => {
      await opts?.onPlanUpdate?.({
        phase: "update",
        explanation: "Inspect code.",
        steps: [{ step: "Patch code", status: "in_progress" }],
      });
      await opts?.onApprovalEvent?.({
        phase: "requested",
        status: "pending",
        command: "pnpm test",
      });
      return { text: "done" } satisfies ReplyPayload;
    };

    await dispatchReplyFromConfig({
      ctx,
      cfg,
      dispatcher,
      replyResolver,
      replyOptions: { suppressDefaultToolProgressMessages: true },
    });

    expect(dispatcher.sendToolResult).toHaveBeenNthCalledWith(1, {
      text: "▸ Patch code",
      isStatusNotice: true,
    });
    expect(dispatcher.sendToolResult).toHaveBeenCalledTimes(1);
    expect(dispatcher.sendFinalReply).toHaveBeenCalledWith({ text: "done" });
  });

  it("delivers verbose tool summaries despite message-tool-only source suppression", async () => {
    setNoAbort();
    sessionStoreMocks.currentEntry = sendPolicySessionEntry("allow", { verboseLevel: "on" });
    const dispatcher = createDispatcher();
    const ctx = buildTestCtx({
      Provider: "telegram",
      ChatType: "direct",
      SessionKey: "agent:main:main",
    });

    const replyResolver = async (_ctx: MsgContext, opts?: GetReplyOptions) => {
      await opts?.onToolResult?.({ text: "`pwd (agent)`" });
      return { text: "done" } satisfies ReplyPayload;
    };

    const result = await dispatchReplyFromConfig(
      createMessageToolOnlyDispatchArgs(ctx, dispatcher, replyResolver),
    );

    expect(result.sourceReplyDeliveryMode).toBe("message_tool_only");
    expect(dispatcher.sendToolResult).toHaveBeenCalledWith({ text: "`pwd (agent)`" });
    expect(dispatcher.sendFinalReply).not.toHaveBeenCalled();
  });

  it("keeps verbose tool summaries suppressed for room events", async () => {
    setNoAbort();
    sessionStoreMocks.currentEntry = sendPolicySessionEntry("allow", { verboseLevel: "on" });
    const dispatcher = createDispatcher();
    const ctx = buildTestCtx({
      Provider: "discord",
      ChatType: "channel",
      InboundEventKind: "room_event",
      SessionKey: "agent:main:discord:channel:C1",
    });

    const replyResolver = async (_ctx: MsgContext, opts?: GetReplyOptions) => {
      await opts?.onToolResult?.({ text: "`pwd (agent)`" });
      return { text: "done" } satisfies ReplyPayload;
    };

    const result = await dispatchReplyFromConfig(
      createMessageToolOnlyDispatchArgs(ctx, dispatcher, replyResolver),
    );

    expect(result.sourceReplyDeliveryMode).toBe("message_tool_only");
    expect(dispatcher.sendToolResult).not.toHaveBeenCalled();
    expect(dispatcher.sendFinalReply).not.toHaveBeenCalled();
  });

  it("delivers verbose tool summaries for Discord channel message-tool-only turns", async () => {
    setNoAbort();
    sessionStoreMocks.currentEntry = sendPolicySessionEntry("allow", { verboseLevel: "on" });
    const dispatcher = createDispatcher();
    const ctx = buildTestCtx({
      Provider: "discord",
      ChatType: "channel",
      IsForum: true,
      SessionKey: "agent:main:discord:channel:C1",
    });

    const replyResolver = async (_ctx: MsgContext, opts?: GetReplyOptions) => {
      await opts?.onToolResult?.({ text: "`pwd (agent)`" });
      return { text: "done" } satisfies ReplyPayload;
    };

    const result = await dispatchReplyFromConfig(
      createMessageToolOnlyDispatchArgs(ctx, dispatcher, replyResolver),
    );

    expect(result.sourceReplyDeliveryMode).toBe("message_tool_only");
    expect(dispatcher.sendToolResult).toHaveBeenCalledWith({ text: "`pwd (agent)`" });
    expect(dispatcher.sendFinalReply).not.toHaveBeenCalled();
  });

  it("still delivers media-only tool payloads when preview tool-progress suppression is enabled", async () => {
    setNoAbort();
    const cfg = emptyConfig;
    const dispatcher = createDispatcher();
    const ctx = buildTestCtx({
      Provider: "telegram",
      ChatType: "direct",
    });

    const replyResolver = async (
      _ctx: MsgContext,
      opts?: GetReplyOptions,
      _cfg?: OpenClawConfig,
    ) => {
      await opts?.onToolResult?.({ mediaUrl: "https://example.com/tts-preview.opus" });
      return { text: "done" } satisfies ReplyPayload;
    };

    await dispatchReplyFromConfig({
      ctx,
      cfg,
      dispatcher,
      replyResolver,
      replyOptions: { suppressDefaultToolProgressMessages: true },
    });

    expect(dispatcher.sendToolResult).toHaveBeenCalledTimes(1);
    expect(firstToolResultPayload(dispatcher)?.mediaUrl).toBe(
      "https://example.com/tts-preview.opus",
    );
    expect(dispatcher.sendFinalReply).toHaveBeenCalledWith({ text: "done" });
  });

  it("fast-aborts without calling the reply resolver", async () => {
    hookMocks.runner.hasHooks.mockImplementation(
      ((hookName?: string) => hookName === "message_received") as () => boolean,
    );
    mocks.tryFastAbortFromMessage.mockResolvedValue({
      handled: true,
      aborted: true,
    });
    mockPluginBinding({
      bindingId: "binding-fast-abort",
      targetSessionKey: "plugin-binding:test:fast-abort",
      conversation: {
        channel: "telegram",
        accountId: "default",
        conversationId: "direct:stop-hook",
      },
      pluginId: "test-plugin",
      pluginRoot: "/tmp/test-plugin",
    });
    const cfg = emptyConfig;
    const dispatcher = createDispatcher();
    const ctx = buildTestCtx({
      Provider: "telegram",
      Body: "/stop",
      SessionKey: "agent:main:telegram:direct:stop-hook",
    });
    const replyResolver = vi.fn(async () => ({ text: "hi" }) as ReplyPayload);

    const result = await dispatchReplyFromConfig({ ctx, cfg, dispatcher, replyResolver });

    expect(replyResolver).not.toHaveBeenCalled();
    expect(readAgentRunTerminalOutcome(result)).toBeUndefined();
    expect(dispatcher.sendFinalReply).toHaveBeenCalledWith({
      text: "⚙️ Agent was aborted.",
    });
    expect(hookMocks.runner.runMessageReceived).toHaveBeenCalledOnce();
    expect(internalHookMocks.triggerInternalHook).toHaveBeenCalledOnce();
    expect(sessionBindingMocks.touch).toHaveBeenCalledWith(
      "binding-fast-abort",
      undefined,
      expect.objectContaining({ channel: "telegram", accountId: "default" }),
    );
  });

  it("fast-resolves /approve before acquiring the active session operation", async () => {
    setNoAbort();
    const reply = { text: "✅ Approval allow-once submitted." };
    mocks.tryFastApproveFromMessage.mockResolvedValue({ handled: true, reply });
    const dispatcher = createDispatcher();
    const replyResolver = vi.fn(async () => ({ text: "should not run" }) as ReplyPayload);
    sessionStoreMocks.currentEntry = FAST_ABORT_SESSION_MODEL;
    const onModelSelected = vi.fn();
    const ctx = buildTestCtx({
      Provider: "imessage",
      MessageSid: "approval-command-message",
      Surface: "imessage",
      Body: "/approve exec-1 allow-once",
      BodyForCommands: "/approve exec-1 allow-once",
      CommandBody: "/approve exec-1 allow-once",
      CommandSource: "text",
      CommandAuthorized: true,
      CommandTurn: {
        kind: "text-slash",
        source: "text",
        authorized: true,
        commandName: "approve",
        body: "/approve exec-1 allow-once",
      },
      SessionKey: "agent:main:imessage:direct:peer",
    });

    await dispatchReplyFromConfig({
      ctx,
      cfg: emptyConfig,
      dispatcher,
      replyResolver,
      replyOptions: { onModelSelected },
    });

    expect(mocks.tryFastApproveFromMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "main",
        sessionKey: "agent:main:imessage:direct:peer",
      }),
    );
    await settleReplyDispatcher({ dispatcher });
    expect(transcriptMocks.appendAssistantMessageToSessionTranscript).toHaveBeenCalledWith(
      expect.objectContaining({ contextFreeCommand: true }),
    );
    expect(replyResolver).not.toHaveBeenCalled();
    expect(dispatcher.sendFinalReply).toHaveBeenCalledWith(reply);
    expect(onModelSelected).toHaveBeenCalledWith({
      provider: "anthropic",
      model: "claude-opus-4-6-20260205",
      thinkLevel: "high",
    });
  });

  it("reports when a fast abort is rejected during finalization", async () => {
    mocks.tryFastAbortFromMessage.mockResolvedValue({
      handled: true,
      aborted: false,
      rejectionReason: "finalizing",
    });
    const dispatcher = createDispatcher();
    const replyResolver = vi.fn(async () => ({ text: "hi" }) as ReplyPayload);

    await dispatchReplyFromConfig({
      ctx: buildTestCtx({ Provider: "telegram", Body: "/stop" }),
      cfg: emptyConfig,
      dispatcher,
      replyResolver,
      formatAbortReplyTextResolver: (_stopped, rejectionReason) =>
        rejectionReason === "finalizing" ? "already finalizing" : "aborted",
    });

    expect(replyResolver).not.toHaveBeenCalled();
    expect(dispatcher.sendFinalReply).toHaveBeenCalledWith({
      text: "already finalizing",
    });
  });

  it("fast-abort reply includes stopped subagent count when provided", async () => {
    mocks.tryFastAbortFromMessage.mockResolvedValue({
      handled: true,
      aborted: true,
      stoppedSubagents: 2,
    });
    const cfg = emptyConfig;
    const dispatcher = createDispatcher();
    const ctx = buildTestCtx({
      Provider: "telegram",
      Body: "/stop",
    });

    await dispatchReplyFromConfig({
      ctx,
      cfg,
      dispatcher,
      replyResolver: vi.fn(async () => ({ text: "hi" }) as ReplyPayload),
    });

    expect(dispatcher.sendFinalReply).toHaveBeenCalledWith({
      text: "⚙️ Agent was aborted. Stopped 2 sub-agents.",
    });
  });

  it("seeds direct fast-abort prefixes from the session-selected model", async () => {
    mocks.tryFastAbortFromMessage.mockResolvedValue({ handled: true, aborted: true });
    sessionStoreMocks.currentEntry = { ...FAST_ABORT_SESSION_MODEL };
    const onModelSelected = vi.fn();

    await dispatchReplyFromConfig({
      ctx: buildTestCtx({
        Provider: "telegram",
        Surface: "telegram",
        Body: "/stop",
        SessionKey: "agent:main:telegram:direct:123",
      }),
      cfg: emptyConfig,
      dispatcher: createDispatcher(),
      fastAbortResolver: mocks.tryFastAbortFromMessage,
      formatAbortReplyTextResolver: () => "⚙️ Agent was aborted.",
      replyOptions: { onModelSelected },
    });

    expect(onModelSelected).toHaveBeenCalledWith({
      provider: "anthropic",
      model: "claude-opus-4-6-20260205",
      thinkLevel: "high",
    });
  });

  it("carries session prefix context through the actual routed fast-abort delivery", async () => {
    mocks.tryFastAbortFromMessage.mockResolvedValue({ handled: true, aborted: true });
    sessionStoreMocks.currentEntry = { ...FAST_ABORT_SESSION_MODEL };

    await dispatchReplyFromConfig({
      ctx: buildTestCtx({
        Provider: "webchat",
        Surface: "webchat",
        OriginatingChannel: "slack",
        OriginatingTo: "channel:C123",
        ExplicitDeliverRoute: true,
        AccountId: "support",
        Body: "/stop",
        SessionKey: "agent:main:main",
      }),
      cfg: emptyConfig,
      dispatcher: createDispatcher(),
    });

    expect(mocks.routeReply).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "slack",
        to: "channel:C123",
        accountId: "support",
        responsePrefixContext: {
          identityName: undefined,
          provider: "anthropic",
          model: "claude-opus-4-6",
          modelFull: "anthropic/claude-opus-4-6-20260205",
          thinkingLevel: "high",
        },
      }),
    );
  });

  it("honors the configured default account when resolving plugin-owned binding fallbacks", async () => {
    setNoAbort();
    sessionBindingMocks.resolveByConversation.mockImplementation(
      (ref: {
        channel: string;
        accountId: string;
        conversationId: string;
        parentConversationId?: string;
      }) =>
        ref.channel === "discord" && ref.accountId === "work" && ref.conversationId === "thread-1"
          ? createPluginBindingRecord({
              bindingId: "plugin:work:thread-1",
              targetSessionKey: "plugin-binding:missing-plugin",
              conversation: {
                channel: "discord",
                accountId: "work",
                conversationId: "thread-1",
              },
              pluginId: "missing-plugin",
              pluginRoot: "/plugins/missing-plugin",
              pluginName: "Missing Plugin",
            })
          : null,
    );

    const cfg = {
      channels: {
        discord: {
          defaultAccount: "work",
        },
      },
    } as OpenClawConfig;
    const dispatcher = createDispatcher();
    const replyResolver = vi.fn(async () => undefined);
    const ctx = buildTestCtx({
      Provider: "discord",
      Surface: "discord",
      To: "discord:thread-1",
      SessionKey: "main",
      BodyForAgent: "fallback",
    });

    await dispatchReplyFromConfig({ ctx, cfg, dispatcher, replyResolver });

    const bindingLookup = firstMockArg(
      sessionBindingMocks.resolveByConversation,
      "conversation binding lookup",
    ) as { accountId?: unknown; channel?: unknown; conversationId?: unknown } | undefined;
    expect(bindingLookup?.channel).toBe("discord");
    expect(bindingLookup?.accountId).toBe("work");
    expect(bindingLookup?.conversationId).toBe("thread-1");
    expect(firstToolResultPayload(dispatcher)?.text).toContain("not currently loaded");
    expect(replyResolver).toHaveBeenCalled();
  });

  it("normalizes accumulated block TTS-only media before final delivery", async () => {
    setNoAbort();
    ttsMocks.state.synthesizeFinalAudio = true;
    replyMediaPathMocks.createReplyMediaPathNormalizer.mockReturnValue(
      async (payload: ReplyPayload) => ({
        ...payload,
        mediaUrl: "/tmp/openclaw-media/normalized-tts.ogg",
        mediaUrls: ["/tmp/openclaw-media/normalized-tts.ogg"],
      }),
    );
    const dispatcher = createDispatcher();
    const ctx = buildTestCtx({
      Provider: "feishu",
      Surface: "feishu",
      SessionKey: "agent:main:feishu:ou_user",
    });
    const replyResolver = async (
      _ctx: MsgContext,
      opts?: GetReplyOptions,
    ): Promise<ReplyPayload | undefined> => {
      await opts?.onBlockReply?.({ text: "Hello from block streaming." });
      return undefined;
    };

    await dispatchReplyFromConfig({ ctx, cfg: emptyConfig, dispatcher, replyResolver });

    const normalizerOptions = replyMediaPathMocks.createReplyMediaPathNormalizer.mock
      .calls[0]?.[0] as { messageProvider?: unknown } | undefined;
    expect(normalizerOptions?.messageProvider).toBe("feishu");
    const finalPayload = firstFinalReplyPayload(dispatcher);
    expect(finalPayload?.mediaUrl).toBe("/tmp/openclaw-media/normalized-tts.ogg");
    expect(finalPayload?.mediaUrls).toStrictEqual(["/tmp/openclaw-media/normalized-tts.ogg"]);
    expect(finalPayload?.audioAsVoice).toBe(true);
    expect(finalPayload?.spokenText).toBe("Hello from block streaming.");
    expect(finalPayload?.trustedLocalMedia).toBe(true);
  });

  it("deduplicates inbound messages by MessageSid and origin", async () => {
    setNoAbort();
    const cfg = emptyConfig;
    const ctx = buildTestCtx({
      OriginatingChannel: "whatsapp",
      OriginatingTo: "whatsapp:+15555550123",
      AccountId: "default",
      MessageSid: "msg-1",
    });
    const replyResolver = vi.fn(async () => ({ text: "hi" }) as ReplyPayload);

    await dispatchTwiceWithFreshDispatchers({
      ctx,
      cfg,
      replyResolver,
    });

    expect(replyResolver).toHaveBeenCalledTimes(1);
  });

  it("releases inbound dedupe when durable ingress aborts before adoption", async () => {
    setNoAbort();
    hookMocks.runner.hasHooks.mockImplementation(
      ((hookName?: string) => hookName === "before_dispatch") as () => boolean,
    );
    const { resolve: markHookStarted, promise: hookStarted } = createDeferred();
    const { resolve: releaseHook, promise: hookRelease } = createDeferred();
    hookMocks.runner.runBeforeDispatch
      .mockImplementationOnce(async () => {
        markHookStarted();
        await hookRelease;
        return undefined;
      })
      .mockResolvedValue(undefined);

    const ctx = buildTestCtx({
      Provider: "telegram",
      Surface: "telegram",
      OriginatingChannel: "telegram",
      OriginatingTo: "user:1",
      SessionKey: "agent:main:telegram:direct:1",
      MessageSid: "pre-adoption-retry",
      BodyForAgent: "retry me",
    });
    const abortController = new AbortController();
    const replyResolver = vi.fn(async () => ({ text: "retried" }) satisfies ReplyPayload);
    const turnAdoptionLifecycle = {
      onAdopted: vi.fn(async () => {}),
      onDeferred: vi.fn(),
      onSettled: vi.fn(),
    };

    const firstDispatch = dispatchReplyFromConfig({
      ctx,
      cfg: emptyConfig,
      dispatcher: createDispatcher(),
      replyOptions: {
        abortSignal: abortController.signal,
        turnAdoptionLifecycle,
      },
      replyResolver,
    });
    await hookStarted;
    abortController.abort(new Error("handler-timeout"));
    releaseHook();
    await expect(firstDispatch).resolves.toMatchObject({ queuedFinal: false });
    expect(replyResolver).not.toHaveBeenCalled();

    await dispatchReplyFromConfig({
      ctx,
      cfg: emptyConfig,
      dispatcher: createDispatcher(),
      replyOptions: { turnAdoptionLifecycle },
      replyResolver,
    });
    expect(replyResolver).toHaveBeenCalledOnce();
  });

  it("retains inbound dedupe when durable ingress aborts after adoption", async () => {
    setNoAbort();
    const ctx = buildTestCtx({
      Provider: "telegram",
      Surface: "telegram",
      OriginatingChannel: "telegram",
      OriginatingTo: "user:1",
      SessionKey: "agent:main:telegram:direct:1",
      MessageSid: "post-adoption-abort",
      BodyForAgent: "run once",
    });
    const turnAdoptionLifecycle = {
      onAdopted: vi.fn(async () => {}),
      onDeferred: vi.fn(),
      onSettled: vi.fn(),
    };
    const firstReplyResolver = vi.fn<InternalGetReplyFromConfig>(async (_ctx, opts) => {
      await opts?.turnAdoptionLifecycle?.onAdopted();
      expect(opts?.replyOperation?.abortForRestart()).toBe(true);
      return undefined;
    });

    await expect(
      dispatchReplyFromConfig({
        ctx,
        cfg: emptyConfig,
        dispatcher: createDispatcher(),
        replyOptions: { turnAdoptionLifecycle },
        replyResolver: firstReplyResolver,
      }),
    ).rejects.toMatchObject({ code: "OPENCLAW_RESTART_ABORT" });
    expect(turnAdoptionLifecycle.onAdopted).toHaveBeenCalledOnce();

    const duplicateReplyResolver = vi.fn(
      async () => ({ text: "duplicate" }) satisfies ReplyPayload,
    );
    await dispatchReplyFromConfig({
      ctx,
      cfg: emptyConfig,
      dispatcher: createDispatcher(),
      replyOptions: { turnAdoptionLifecycle },
      replyResolver: duplicateReplyResolver,
    });
    expect(duplicateReplyResolver).not.toHaveBeenCalled();
  });

  it("attributes the processed outcome on completed and duplicate returns", async () => {
    setNoAbort();
    const cfg = emptyConfig;
    const ctx = buildTestCtx({
      OriginatingChannel: "whatsapp",
      OriginatingTo: "whatsapp:+15555550123",
      AccountId: "default",
      MessageSid: "msg-duplicate-attributed",
    });
    const replyResolver = vi.fn(async () => ({ text: "hi" }) as ReplyPayload);

    const first = await withDispatchProcessedOutcomeSink(() =>
      dispatchReplyFromConfig({ ctx, cfg, replyResolver, dispatcher: createDispatcher() }),
    );
    const duplicate = await withDispatchProcessedOutcomeSink(() =>
      dispatchReplyFromConfig({ ctx, cfg, replyResolver, dispatcher: createDispatcher() }),
    );

    expect(replyResolver).toHaveBeenCalledTimes(1);
    expect(first.processedOutcome).toEqual({ outcome: "completed" });
    // The duplicate skip queues nothing; the sink must name the branch so the
    // kernel's zero-count warning is attributable to a benign dedupe hit.
    expect(duplicate.processedOutcome).toEqual({ outcome: "skipped", reason: "duplicate" });
  });

  it("keeps message-tool-only delivery mode on duplicate inbound returns", async () => {
    setNoAbort();
    const cfg = {
      messages: {
        groupChat: { visibleReplies: "message_tool" },
      },
    } satisfies OpenClawConfig;
    const ctx = buildTestCtx({
      Provider: "telegram",
      Surface: "telegram",
      ChatType: "channel",
      To: "telegram:chat:123",
      MessageSid: "msg-tool-only-duplicate",
      SessionKey: "agent:main:telegram:channel:123",
    });
    const replyResolver = vi.fn(async () => ({ text: "hi" }) as ReplyPayload);

    const [first, duplicate] = await dispatchTwiceWithFreshDispatchers({
      ctx,
      cfg,
      replyResolver,
    });

    expect(replyResolver).toHaveBeenCalledTimes(1);
    expect(first.sourceReplyDeliveryMode).toBe("message_tool_only");
    expect(duplicate.sourceReplyDeliveryMode).toBe("message_tool_only");
  });

  it("does not mark duplicate inbound returns as tool-only when message is unavailable", async () => {
    setNoAbort();
    const cfg = {
      messages: {
        groupChat: { visibleReplies: "message_tool" },
      },
      tools: { allow: ["read"] },
    } as OpenClawConfig;
    const ctx = buildTestCtx({
      Provider: "telegram",
      Surface: "telegram",
      ChatType: "channel",
      To: "telegram:chat:123",
      MessageSid: "msg-tool-unavailable-duplicate",
      SessionKey: "agent:main:telegram:channel:123",
    });
    const replyResolver = vi.fn(async () => ({ text: "visible fallback" }) as ReplyPayload);

    const [first, duplicate] = await dispatchTwiceWithFreshDispatchers({
      ctx,
      cfg,
      replyResolver,
    });

    expect(replyResolver).toHaveBeenCalledTimes(1);
    expect(first.sourceReplyDeliveryMode).toBeUndefined();
    expect(duplicate.sourceReplyDeliveryMode).toBeUndefined();
  });

  it.each([
    {
      name: "keeps local discord exec approval tool prompts when the native runtime is inactive",
      channel: "discord" as const,
      nativeActive: false,
    },
    {
      name: "suppresses local discord exec approval tool prompts when the native runtime is active",
      channel: "discord" as const,
      nativeActive: true,
    },
    {
      name: "keeps local signal exec approval tool prompts when the native runtime is inactive",
      channel: "signal" as const,
      nativeActive: false,
    },
    {
      name: "suppresses local signal exec approval tool prompts when the native runtime is active",
      channel: "signal" as const,
      nativeActive: true,
    },
  ])("$name", async ({ channel, nativeActive }) => {
    setNoAbort();
    const reporter = nativeActive
      ? createApprovalNativeRouteReporter({
          handledKinds: new Set(["exec"]),
          channel,
          channelLabel: channel === "discord" ? "Discord" : "Signal",
          accountId: "default",
          requestGateway: async <T>() => ({ ok: true }) as T,
          shouldHandle: () => true,
          classifyRoute: () => "unbound",
        })
      : undefined;
    reporter?.start();
    try {
      const dispatcher = createDispatcher();
      await dispatchReplyFromConfig({
        ctx: buildTestCtx({
          Provider: channel,
          Surface: channel,
          AccountId: "default",
          SessionKey: channel === "signal" ? "agent:main:signal:+15551230000" : undefined,
        }),
        cfg: createNativeApprovalTestConfig(channel),
        dispatcher,
        replyResolver: createNativeApprovalReplyResolver(channel),
      });

      if (nativeActive) {
        expect(dispatcher.sendToolResult).not.toHaveBeenCalled();
      } else {
        expect(firstToolResultPayload(dispatcher)?.text).toBe("Approval required.");
      }
      expect(firstFinalReplyPayload(dispatcher)?.text).toBe("done");
    } finally {
      await reporter?.stop();
    }
  });

  it("keeps local signal exec approval tool prompts when top-level exec approvals are disabled", async () => {
    setNoAbort();
    const cfg = {
      channels: {
        signal: {
          enabled: true,
        },
      },
      approvals: {
        exec: {
          enabled: false,
        },
      },
    } as OpenClawConfig;
    const reporter = createApprovalNativeRouteReporter({
      handledKinds: new Set(["exec"]),
      channel: "signal",
      channelLabel: "Signal",
      accountId: "default",
      requestGateway: async <T>() => ({ ok: true }) as T,
      shouldHandle: () => true,
      classifyRoute: () => "unbound",
    });
    reporter.start();
    try {
      const dispatcher = createDispatcher();
      const ctx = buildTestCtx({
        Provider: "signal",
        Surface: "signal",
        AccountId: "default",
        SessionKey: "agent:main:signal:+15551230000",
      });
      const replyResolver = vi.fn(async (_ctx: MsgContext, options?: GetReplyOptions) => {
        await options?.onToolResult?.({
          text: "Approval required.",
          channelData: {
            execApproval: {
              approvalId: "12345678-1234-1234-1234-123456789012",
              approvalSlug: "12345678",
              approvalKind: "exec",
              sessionKey: "agent:main:signal:+15551230000",
              allowedDecisions: ["allow-once", "allow-always", "deny"],
            },
          },
        });
        return { text: "done" } as ReplyPayload;
      });

      await dispatchReplyFromConfig({ ctx, cfg, dispatcher, replyResolver });

      expect(firstToolResultPayload(dispatcher)?.text).toBe("Approval required.");
      expect(firstFinalReplyPayload(dispatcher)?.text).toBe("done");
    } finally {
      await reporter.stop();
    }
  });

  it("deduplicates same-agent inbound replies across main and direct session keys", async () => {
    setNoAbort();
    hookMocks.runner.hasHooks.mockReturnValue(false);
    const cfg = emptyConfig;
    const replyResolver = vi.fn(async () => ({ text: "hi" }) as ReplyPayload);
    const baseCtx = buildTestCtx({
      Provider: "telegram",
      Surface: "telegram",
      OriginatingChannel: "telegram",
      OriginatingTo: "telegram:7463849194",
      MessageSid: "msg-1",
      SessionKey: "agent:main:main",
    });

    await dispatchReplyFromConfig({
      ctx: baseCtx,
      cfg,
      dispatcher: createDispatcher(),
      replyResolver,
    });
    await dispatchReplyFromConfig({
      ctx: {
        ...baseCtx,
        SessionKey: "agent:main:telegram:direct:7463849194",
      },
      cfg,
      dispatcher: createDispatcher(),
      replyResolver,
    });

    expect(replyResolver).toHaveBeenCalledTimes(1);
  });

  it("emits message_received hook with originating channel metadata", async () => {
    setNoAbort();
    hookMocks.runner.hasHooks.mockReturnValue(true);
    installThreadingTestPlugin({ id: "telegram" });
    const cfg = emptyConfig;
    const dispatcher = createDispatcher();
    const ctx = buildTestCtx({
      Provider: "slack",
      Surface: "slack",
      OriginatingChannel: "Telegram",
      OriginatingTo: "telegram:999",
      CommandBody: "/search hello",
      RawBody: "raw text",
      Body: "body text",
      Timestamp: 1710000000000,
      MessageSidFull: "sid-full",
      SenderId: "user-1",
      SenderName: "Alice",
      SenderUsername: "alice",
      SenderE164: "+15555550123",
      AccountId: "acc-1",
      GroupSpace: "guild-123",
      GroupChannel: "alerts",
    });

    const replyResolver = async () => ({ text: "hi" }) satisfies ReplyPayload;
    await dispatchReplyFromConfig({ ctx, cfg, dispatcher, replyResolver });

    const [event, hookContext] = firstMockCall(
      hookMocks.runner.runMessageReceived,
      "message received hook",
    ) as
      | [
          {
            content?: unknown;
            from?: unknown;
            metadata?: Record<string, unknown>;
            timestamp?: unknown;
          },
          { accountId?: unknown; channelId?: unknown; conversationId?: unknown },
        ]
      | [];
    expect(event?.from).toBe(ctx.From);
    expect(event?.content).toBe("/search hello");
    expect(event?.timestamp).toBe(1710000000000);
    expect(event?.metadata?.originatingChannel).toBe("Telegram");
    expect(event?.metadata?.originatingTo).toBe("telegram:999");
    expect(event?.metadata?.messageId).toBe("sid-full");
    expect(event?.metadata?.senderId).toBe("user-1");
    expect(event?.metadata?.senderName).toBe("Alice");
    expect(event?.metadata?.senderUsername).toBe("alice");
    expect(event?.metadata?.senderE164).toBe("+15555550123");
    expect(event?.metadata?.guildId).toBe("guild-123");
    expect(event?.metadata?.channelName).toBe("alerts");
    expect(hookContext?.channelId).toBe("telegram");
    expect(hookContext?.accountId).toBe("acc-1");
    expect(hookContext?.conversationId).toBe("telegram:999");
  });

  it("does not emit shared message_received hooks when the channel emitted them itself", async () => {
    setNoAbort();
    hookMocks.runner.hasHooks.mockImplementation(
      ((hookName?: string) => hookName === "message_received") as () => boolean,
    );
    const cfg = emptyConfig;
    const dispatcher = createDispatcher();
    const ctx = buildTestCtx({
      OriginatingChannel: "whatsapp",
      OriginatingTo: "whatsapp:+15555550123",
      CommandBody: "hello",
      RawBody: "hello",
      Body: "hello",
      AccountId: "default",
      MessageSid: "wa-msg-1",
      SessionKey: "agent:main:whatsapp:+15555550123",
      SuppressMessageReceivedHooks: true,
    });

    const replyResolver = vi.fn(async () => ({ text: "hi" }) satisfies ReplyPayload);
    await dispatchReplyFromConfig({ ctx, cfg, dispatcher, replyResolver });

    expect(replyResolver).toHaveBeenCalledTimes(1);
    expect(hookMocks.runner.runMessageReceived).not.toHaveBeenCalled();
    expect(internalHookMocks.createInternalHookEvent).not.toHaveBeenCalledWith(
      "message",
      "received",
      expect.anything(),
      expect.anything(),
    );
    expect(internalHookMocks.triggerInternalHook).not.toHaveBeenCalled();
  });
});
/* oxlint-disable max-lines -- TODO: split this grandfathered oversized file. */
