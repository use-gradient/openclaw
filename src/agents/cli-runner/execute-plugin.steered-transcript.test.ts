import { expect, it, vi } from "vitest";
import { createSteeredCliMessageInjection } from "./execute-plugin.steered-transcript.js";

it("starts a new input's reply state once native owns the steered input", async () => {
  const order: string[] = [];
  const injection = createSteeredCliMessageInjection({
    getInjection: () => ({
      isAvailable: () => true,
      queueMessage: async (_text, withCurrent) => {
        await withCurrent(() => order.push("native-submit"));
      },
    }),
    signal: new AbortController().signal,
    context: {
      params: { cwd: process.cwd(), workspaceDir: process.cwd() },
      backendResolved: { id: "claude-cli" },
    },
    onInputSubmitted: vi.fn(() => order.push("input-submitted")),
  });
  await injection.queueMessage("follow-up", undefined, () => {}, "run");
  expect(order).toEqual(["native-submit", "input-submitted"]);
});

it("rewords steered slash text so Claude takes it mid-turn", async () => {
  const sent: string[] = [];
  const steer = (id: string, text: string) =>
    createSteeredCliMessageInjection({
      getInjection: () => ({
        isAvailable: () => true,
        queueMessage: async (native, withCurrent) => {
          await withCurrent(() => sent.push(native));
        },
      }),
      signal: new AbortController().signal,
      context: {
        params: { cwd: process.cwd(), workspaceDir: process.cwd() },
        backendResolved: { id },
      },
    }).queueMessage(text, undefined, () => {}, "run");
  await steer("claude-cli", " /ponytail fix it");
  await steer("claude-cli", "plain text");
  await steer("codex-cli", "/ponytail fix it");
  expect(sent).toEqual(["Run /ponytail fix it", "plain text", "/ponytail fix it"]);
});
