import fs from "node:fs";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import type { SkillBinTrustEntry } from "../infra/exec-approvals.js";
import { NODE_AGENT_CLI_CLAUDE_RUN_COMMAND } from "../infra/node-commands.js";
import { NODE_DESKTOP_STREAM_COMMAND } from "../shared/node-desktop-stream.js";
import { captureEnv, setTestEnvValue } from "../test-utils/env.js";
import type { SkillBinsProvider } from "./runtime-skill-bins.js";
import {
  createNodeHostClient,
  frame,
  holdInvoke,
  mocks,
  startRuntime,
} from "./runtime.test-support.js";

type SkillBinsResponse = { bins: string[] };
describe("node-host skill-bin cache", () => {
  const requests: Array<ReturnType<typeof createDeferred<SkillBinsResponse>>> = [];
  const observed = new Map<string, SkillBinTrustEntry[]>();
  const invokes: Promise<void>[] = [];
  const name = path.basename(process.execPath);
  const response = { bins: [name] };
  const expected = [{ name, resolvedPath: fs.realpathSync(process.execPath) }];
  let runtime: Awaited<ReturnType<typeof startRuntime>> | undefined;
  let environment: ReturnType<typeof captureEnv>;
  const invoke = (id: string) => {
    const pending = expectDefined(runtime, "started runtime").invoke({
      ...frame,
      id,
      command: "system.run",
    });
    invokes.push(pending);
    return pending;
  };

  beforeEach(async () => {
    requests.length = 0;
    invokes.length = 0;
    observed.clear();
    runtime = undefined;
    environment = captureEnv(["PATH"]);
    setTestEnvValue("PATH", path.dirname(process.execPath));
    runtime = await startRuntime(
      createNodeHostClient(() => {
        const request = createDeferred<SkillBinsResponse>();
        requests.push(request);
        return request.promise;
      }),
    );
    mocks.handleInvoke.mockImplementation(async (...args: unknown[]) => {
      const request = args[0] as typeof frame;
      const provider = args[2] as SkillBinsProvider;
      observed.set(request.id, await provider.current());
    });
  });
  afterEach(async () => {
    try {
      await runtime?.cancelAll();
      for (const request of requests) {
        request.resolve({ bins: [] });
      }
      await Promise.allSettled(invokes);
      await runtime?.close();
    } finally {
      mocks.handleInvoke.mockReset();
      environment.restore();
    }
  });
  it("shares a failed cold refresh and permits retry", async () => {
    const requestCount = requests.length + 1;
    const first = invoke("first");
    const second = invoke("second");
    await vi.waitFor(() => expect(requests).toHaveLength(requestCount));
    expectDefined(requests[requestCount - 1], "failed skill refresh").reject(
      new Error("Gateway unavailable"),
    );
    await Promise.all([first, second]);
    for (const id of ["first", "second"]) {
      expect(observed.get(id)).toEqual([]);
    }
    const retry = invoke("retry");
    const joined = invoke("joined-retry");
    await vi.waitFor(() => expect(requests).toHaveLength(requestCount + 1));
    expectDefined(requests[requestCount], "retried skill refresh").resolve(response);
    await Promise.all([retry, joined]);
    await invoke("warm");
    for (const id of ["retry", "joined-retry", "warm"]) {
      expect(observed.get(id)).toEqual(expected);
    }
    expect(requests).toHaveLength(requestCount + 1);
  });

  it("keeps pending old-connection results out of the replacement cache", async () => {
    const old = invoke("old");
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    await expectDefined(runtime, "started runtime").cancelAll();
    const replacement = invoke("replacement");
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expectDefined(requests[0], "retired connection refresh").resolve(response);
    await old;
    expect(observed.has("replacement")).toBe(false);
    expectDefined(requests[1], "replacement connection refresh").resolve({ bins: [] });
    await replacement;
    await invoke("replacement-warm");
    expect(observed.get("replacement")).toEqual([]);
    expect(observed.get("replacement-warm")).toEqual([]);
    expect(requests).toHaveLength(2);
  });
});

describe("node-host invocation cancellation", () => {
  it("does not admit a queued invocation after its connection is retired", async () => {
    const runtime = await startRuntime();
    const pending = runtime.invoke({ ...frame, command: "system.run" });
    await runtime.cancelAll();
    await pending;
    expect(mocks.handleInvoke).not.toHaveBeenCalled();
    await runtime.close();
  });

  it("cancels a superseded invocation without orphaning its replacement", async () => {
    const first = holdInvoke();
    const second = holdInvoke();
    const runtime = await startRuntime();
    const firstInvoke = runtime.invoke({ ...frame, command: "system.run" });
    await vi.waitFor(() => expect(first.signal).toBeDefined());

    const secondInvoke = runtime.invoke({ ...frame, command: "system.run" });
    await vi.waitFor(() => expect(second.signal).toBeDefined());

    expect(first.signal?.aborted).toBe(true);
    expect(second.signal?.aborted).toBe(false);
    expect(second.io).toBeUndefined();

    first.release();
    await firstInvoke;
    expect(second.signal?.aborted).toBe(false);
    runtime.cancel(frame.id);

    expect(second.signal?.aborted).toBe(true);
    second.release();
    await secondInvoke;
    await runtime.close();
  });
});

describe("node-host desktop manifest", () => {
  it("emits desktop statuses without control-channel heartbeats", async () => {
    const runtime = await startRuntime();
    await runtime.invoke({ ...frame, command: NODE_DESKTOP_STREAM_COMMAND });

    expect(mocks.progressStartHeartbeats).not.toHaveBeenCalled();
    const lastCall = mocks.handleInvoke.mock.calls.at(-1) as unknown[] | undefined;
    const invokeRuntime = lastCall?.[4] as
      | { emitProgress?: (text: string) => Promise<void> }
      | undefined;
    await invokeRuntime?.emitProgress?.("attached\n");
    expect(mocks.progressWrite).toHaveBeenCalledWith("attached\n");
    await runtime.close();
  });
});

async function withFramedInvoke(
  run: (
    runtime: Awaited<ReturnType<typeof startRuntime>>,
    held: ReturnType<typeof holdInvoke>,
  ) => Promise<void>,
  request: Parameters<Awaited<ReturnType<typeof startRuntime>>["invoke"]>[0] = frame,
) {
  const held = holdInvoke();
  const runtime = await startRuntime();
  const invoking = runtime.invoke(request);
  try {
    await vi.waitFor(() =>
      expect(
        request.command === NODE_AGENT_CLI_CLAUDE_RUN_COMMAND ? held.signal : held.io,
      ).toBeDefined(),
    );
    await run(runtime, held);
  } finally {
    held.release();
    await invoking;
    await runtime.close();
  }
}

describe("node-host invoke input dispatch", () => {
  it.each([
    ["true", '{"skillRuntime":true}', true],
    ["absent", "{}", false],
    ["false", '{"skillRuntime":false}', false],
    ["string", '{"skillRuntime":"true"}', false],
    ["malformed", '{"skillRuntime":true', false],
    ["nonobject", '[{"skillRuntime":true}]', false],
    ["JSON whitespace", ' \t\r\n{"skillRuntime":true}', true],
    ["escaped key", '{"skill\\u0052untime":true}', true],
    ["oversize", `${" ".repeat(2 * 1024 * 1024)}{"skillRuntime":true}`, false],
  ] as const)("selects Claude skill frames for %s", async (_name, paramsJSON, framed) => {
    await withFramedInvoke(
      async (runtime, held) => {
        const received: Uint8Array[] = [];
        held.io?.frames?.onMessage((message) => {
          received.push(message);
        });
        if (framed) {
          await vi.waitFor(() =>
            expect(mocks.progressWrite).toHaveBeenCalledWith('{"v":1,"kind":"ready"}'),
          );
        }
        runtime.handleInput(
          frame.id,
          0,
          '{"v":1,"kind":"data","message":0,"index":0,"last":true,"data":"AP8R"}',
        );
        expect(received).toEqual(framed ? [Uint8Array.of(0, 255, 17)] : []);
      },
      { ...frame, command: NODE_AGENT_CLI_CLAUDE_RUN_COMMAND, paramsJSON },
    );
  });

  it("registers framed readiness before exchanging binary messages", async () => {
    await withFramedInvoke(async (runtime, held) => {
      expect(mocks.progressWrite).not.toHaveBeenCalled();

      const received = vi.fn();
      const unsubscribe = held.io?.frames?.onMessage(received);

      await vi.waitFor(() =>
        expect(mocks.progressWrite).toHaveBeenCalledWith(JSON.stringify({ v: 1, kind: "ready" })),
      );
      await held.io?.frames?.send(Uint8Array.from([0, 255]));
      runtime.handleInput(frame.id, 0, mocks.progressWrite.mock.calls[1]![0]);
      expect(received).toHaveBeenCalledExactlyOnceWith(Uint8Array.from([0, 255]));
      expect(unsubscribe).toEqual(expect.any(Function));
      unsubscribe?.();
    });
  });

  it("aborts the invocation when its framed plugin message listener fails", async () => {
    await withFramedInvoke(async (runtime, held) => {
      held.io?.frames?.onMessage(() => {
        throw new Error("plugin message rejected");
      });
      await vi.waitFor(() => expect(mocks.progressWrite).toHaveBeenCalledOnce());

      expect(() =>
        runtime.handleInput(
          frame.id,
          0,
          JSON.stringify({
            v: 1,
            kind: "data",
            message: 0,
            index: 0,
            last: true,
            data: "eA==",
          }),
        ),
      ).not.toThrow();
      expect(held.io?.signal.aborted).toBe(true);
      expect(held.io?.signal.reason).toEqual(
        expect.objectContaining({ message: "plugin message rejected" }),
      );
      await expect(held.io?.frames?.send(Uint8Array.from([1]))).rejects.toThrow(/closed/i);
    });
  });

  it("delivers buffered and live input in sequence without replaying duplicates", async () => {
    await withFramedInvoke(async (runtime, held) => {
      runtime.handleInput("unknown", 0, "unknown");
      runtime.handleInput(frame.id, 0, "first");
      runtime.handleInput(frame.id, 1, "second");
      const input = vi.fn();
      held.io?.onInput(input);
      expect(input.mock.calls).toEqual([["first"], ["second"]]);
      runtime.handleInput(frame.id, 1, "duplicate");
      runtime.handleInput(frame.id, 3, "gap");
      runtime.handleInput(frame.id, 4, "next");
      expect(input.mock.calls).toEqual([["first"], ["second"], ["gap"], ["next"]]);
    });
  });

  it("aborts without delivering partial input when the pre-spawn buffer overflows", async () => {
    await withFramedInvoke(async (runtime, held) => {
      const chunk = "x".repeat(16 * 1024 - 1);

      for (let seq = 0; seq < 5; seq += 1) {
        runtime.handleInput(frame.id, seq, `${seq}${chunk}`);
      }
      expect(held.io?.signal.aborted).toBe(true);
      const input = vi.fn();
      held.io?.onInput(input);
      expect(input).not.toHaveBeenCalled();
      runtime.handleInput(frame.id, 5, "continued");
      expect(input).not.toHaveBeenCalled();
    });
  });
});
