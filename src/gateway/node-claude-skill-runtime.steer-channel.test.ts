/** Tests the optional same-turn input channel for a Claude turn on a paired node. */
import { expect, it, vi } from "vitest";
import * as admittedRun from "../agents/admitted-run-context.js";
import { buildPreparedCliRunContext } from "../agents/cli-runner.test-helpers.js";
import {
  NODE_CLAUDE_SKILLS_CAPABILITY,
  NODE_CLAUDE_STEER_CAPABILITY,
} from "../infra/node-claude-skill-protocol.js";
import * as gatewayScope from "../plugins/runtime/gateway-request-scope.js";
import { prepareNodeClaudeSkillRuntime } from "./node-claude-skill-runtime.js";

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) =>
      subsystem === "gateway/node-claude-skills"
        ? ({ warn } as never)
        : actual.createSubsystemLogger(subsystem),
  };
});

it("logs a steer channel it cannot open and leaves the turn as it was", async () => {
  const context = buildPreparedCliRunContext({
    sessionKey: "agent:main:main",
    sessionEntry: { sessionId: "s1", updatedAt: 1, execHost: "node", execNode: "node-a" },
  });
  context.params.replyOperation = {} as never;
  vi.spyOn(admittedRun, "resolveAdmittedRunActiveAssertion").mockReturnValue((() => {}) as never);
  // The channel check sees a steerable node; opening the channel then finds it gone.
  vi.spyOn(gatewayScope, "getInProcessGatewayRequestContext")
    .mockReturnValueOnce({
      nodeRegistry: {
        get: () => ({ caps: [NODE_CLAUDE_STEER_CAPABILITY, NODE_CLAUDE_SKILLS_CAPABILITY] }),
      },
    } as never)
    .mockReturnValueOnce(undefined);

  await expect(
    prepareNodeClaudeSkillRuntime(context, new AbortController().signal),
  ).resolves.toBeUndefined();
  expect(warn).toHaveBeenCalledOnce();
  expect(warn.mock.calls[0]?.[0]).toContain("Paired node needs claude-cli-skills-v1");
});
