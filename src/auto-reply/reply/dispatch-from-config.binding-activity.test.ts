import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionBindingRecord } from "../../infra/outbound/session-binding-service.js";
import { createPluginBindingRecord } from "./conversation-binding.test-fixtures.js";
import {
  createDispatcher,
  emptyConfig,
  hookMocks,
  mockPluginBindingClaim,
  mocks,
  sessionBindingMocks,
} from "./dispatch-from-config.shared.test-harness.js";
import {
  createDispatchGate,
  describe0BeforeEach0,
  dispatchReplyFromConfig,
  globalBeforeAll0,
  setNoAbort,
} from "./dispatch-from-config.test-support.js";
import { buildTestCtx } from "./test-ctx.js";

beforeAll(globalBeforeAll0);

describe("dispatch binding activity settlement", () => {
  beforeEach(() => {
    describe0BeforeEach0();
    mocks.tryFastAbortFromMessage.mockClear();
  });

  it.each([
    { mode: "plugin claim", fail: false, aborted: false, stoppedSubagents: 0 },
    { mode: "plugin claim", fail: true, aborted: false, stoppedSubagents: 0 },
    { mode: "fast abort", fail: false, aborted: true, stoppedSubagents: 0 },
    { mode: "fast abort", fail: true, aborted: true, stoppedSubagents: 0 },
    { mode: "fast abort", fail: true, aborted: false, stoppedSubagents: 1 },
    { mode: "fast abort", fail: true, aborted: false, stoppedSubagents: 0 },
  ])(
    "awaits binding activity before $mode (failure: $fail, aborted: $aborted, stopped: $stoppedSubagents)",
    async ({ mode, fail, aborted, stoppedSubagents }) => {
      setNoAbort();
      mockPluginBindingClaim();
      const binding = createPluginBindingRecord({
        bindingId: "binding-await-activity",
        targetSessionKey: "plugin-binding:test:activity",
        conversation: {
          channel: "discord",
          accountId: "default",
          conversationId: "channel:activity",
        },
        pluginRoot: "/tmp/test-plugin",
      });
      const lookup = createDispatchGate<typeof binding>();
      sessionBindingMocks.resolveByConversation.mockImplementation(() => {
        throw new Error("dispatch must await binding reads");
      });
      sessionBindingMocks.resolveByConversationAsync
        .mockResolvedValue(binding)
        .mockImplementationOnce(lookup.wait);
      if (mode === "fast abort") {
        mocks.tryFastAbortFromMessage.mockResolvedValue({
          handled: true,
          aborted,
          stoppedSubagents,
        });
      }
      const mutation = createDispatchGate();
      sessionBindingMocks.touch.mockImplementationOnce(mutation.wait);
      const dispatcher = createDispatcher();
      const replyResolver = vi.fn(async () => ({ text: "should not run" }));
      const params = {
        ctx: buildTestCtx({
          Provider: "discord",
          Surface: "discord",
          To: "channel:activity",
          Body: mode === "fast abort" ? "/stop" : "hello",
          SessionKey: "agent:main:discord:channel:activity",
          MessageSid: "binding-activity-message",
        }),
        cfg: emptyConfig,
        dispatcher,
        replyResolver,
      };
      const dispatch = dispatchReplyFromConfig(params);
      await Promise.race([lookup.started, dispatch]);
      expect(sessionBindingMocks.touch).not.toHaveBeenCalled();
      expect(hookMocks.runner.runInboundClaimForPluginOutcome).not.toHaveBeenCalled();
      expect(hookMocks.runner.runMessageReceived).not.toHaveBeenCalled();
      expect(dispatcher.sendFinalReply).not.toHaveBeenCalled();
      lookup.resolve(binding);
      await mutation.started;
      expect(hookMocks.runner.runInboundClaimForPluginOutcome).not.toHaveBeenCalled();
      expect(hookMocks.runner.runMessageReceived).not.toHaveBeenCalled();
      expect(dispatcher.sendFinalReply).not.toHaveBeenCalled();
      if (fail) {
        const failure = expect(dispatch).rejects.toThrow("activity persistence failed");
        mutation.reject(new Error("activity persistence failed"));
        await failure;
        expect(hookMocks.runner.runInboundClaimForPluginOutcome).not.toHaveBeenCalled();
        expect(dispatcher.sendFinalReply).not.toHaveBeenCalled();
        if (mode === "fast abort") {
          await dispatchReplyFromConfig(params);
          expect(mocks.tryFastAbortFromMessage).toHaveBeenCalledTimes(
            aborted || stoppedSubagents > 0 ? 1 : 2,
          );
        }
      } else {
        mutation.resolve();
        await dispatch;
        if (mode === "plugin claim") {
          expect(hookMocks.runner.runInboundClaimForPluginOutcome).toHaveBeenCalledOnce();
        } else {
          expect(dispatcher.sendFinalReply).toHaveBeenCalledWith({ text: "⚙️ Agent was aborted." });
        }
      }
      expect(replyResolver).not.toHaveBeenCalled();
    },
  );

  it.each([
    { change: "bindingId" },
    { change: "targetSessionKey" },
    { change: "boundAt" },
    { change: "targetKind" },
  ] as const)("settles replacement plugin ownership after $change changes", async ({ change }) => {
    setNoAbort();
    mockPluginBindingClaim();
    const original: SessionBindingRecord = createPluginBindingRecord({
      bindingId: "binding-owner-before",
      targetSessionKey: "plugin-binding:test:before",
      conversation: {
        channel: "discord",
        accountId: "default",
        conversationId: "channel:activity",
      },
      pluginRoot: "/tmp/test-plugin",
    });
    const replacement: SessionBindingRecord = {
      ...original,
      bindingId: change === "bindingId" ? "binding-owner-after" : original.bindingId,
      boundAt: change === "boundAt" ? original.boundAt + 1 : original.boundAt,
      targetSessionKey:
        change === "targetSessionKey" || change === "bindingId"
          ? "plugin-binding:test:after"
          : original.targetSessionKey,
      targetKind: change === "targetKind" ? "subagent" : original.targetKind,
    };
    let current = original;
    sessionBindingMocks.resolveByConversationAsync.mockImplementation(async () => current);
    const firstActivity = createDispatchGate();
    const replacementActivity = createDispatchGate();
    sessionBindingMocks.touch
      .mockImplementationOnce(firstActivity.wait)
      .mockImplementationOnce(replacementActivity.wait);
    const dispatcher = createDispatcher();
    const dispatch = dispatchReplyFromConfig({
      ctx: buildTestCtx({
        Provider: "discord",
        Surface: "discord",
        To: "channel:activity",
        SessionKey: "agent:main:discord:channel:activity",
        Body: "hello",
      }),
      cfg: emptyConfig,
      dispatcher,
    });
    await Promise.race([firstActivity.started, dispatch]);
    current = replacement;
    firstActivity.resolve();
    await Promise.race([replacementActivity.started, dispatch]);
    expect(sessionBindingMocks.touch).toHaveBeenCalledTimes(2);
    expect(hookMocks.runner.runInboundClaimForPluginOutcome).not.toHaveBeenCalled();
    replacementActivity.resolve();
    await dispatch;
    expect(hookMocks.runner.runInboundClaimForPluginOutcome).toHaveBeenCalledExactlyOnceWith(
      "openclaw-codex-app-server",
      expect.anything(),
      expect.objectContaining({
        pluginBinding: expect.objectContaining({
          bindingId: current.bindingId,
          boundAt: current.boundAt,
        }),
      }),
    );
    expect(sessionBindingMocks.touch).toHaveBeenCalledTimes(2);
  });
});
