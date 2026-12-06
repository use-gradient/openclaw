import { describe, expect, it } from "vitest";
import { createClaudeSteering, withClaudeSteeringArgs } from "./claude-steering.js";

function fakeStdin() {
  const lines: Record<string, unknown>[] = [];
  const stdin = {
    writableEnded: false,
    destroyed: false,
    write(data: string | Buffer) {
      for (const line of String(data).split("\n").filter(Boolean)) {
        lines.push(JSON.parse(line) as Record<string, unknown>);
      }
    },
    end() {
      stdin.writableEnded = true;
    },
  };
  return { stdin, lines };
}

function setup() {
  let handler: ((text: string) => Promise<boolean>) | undefined;
  const steering = createClaudeSteering({
    setInputHandler: (next) => {
      handler = next;
    },
    rewrite: (text) => text.replace("/gateway/", "/node/"),
  });
  const { stdin, lines } = fakeStdin();
  const out: string[] = [];
  const emit = (record: Record<string, unknown>) => {
    out.push(steering.filter(Buffer.from(`${JSON.stringify(record)}\n`)).toString("utf8"));
  };
  return {
    steering,
    stdin,
    lines,
    out,
    emit,
    send: (text: string) => handler?.(text) ?? Promise.resolve(false),
    hasHandler: () => handler !== undefined,
  };
}

const lifecycle = (uuid: unknown, state: string) => ({
  type: "command_lifecycle",
  command_uuid: uuid,
  state,
});
const result = { type: "result", subtype: "success", result: "done" };

describe("withClaudeSteeringArgs", () => {
  it("switches input to stream-json and adds replay and verbose once", () => {
    expect(
      withClaudeSteeringArgs(["-p", "--input-format", "text", "--verbose", "--model", "m"]),
    ).toEqual([
      "-p",
      "--verbose",
      "--model",
      "m",
      "--input-format",
      "stream-json",
      "--replay-user-messages",
    ]);
  });
});

describe("createClaudeSteering", () => {
  it("writes the opening message as stream-json with its own uuid", () => {
    const t = setup();
    t.steering.attach(t.stdin, "hello");
    expect(t.lines).toEqual([
      {
        type: "user",
        message: { role: "user", content: "hello" },
        parent_tool_use_id: null,
        uuid: expect.any(String),
      },
    ]);
  });

  it("confirms a steer when Claude starts it and folds it into the same result", async () => {
    const t = setup();
    t.steering.attach(t.stdin, "first");
    const receipt = t.send("see /gateway/file");
    const steer = t.lines[1]!;
    expect(steer.message).toEqual({ role: "user", content: "see /node/file" });
    t.emit(lifecycle(steer.uuid, "queued"));
    t.emit(lifecycle(steer.uuid, "started"));
    await expect(receipt).resolves.toBe(true);
    t.emit(result);
    expect(t.out.at(-1)).toBe(`${JSON.stringify(result)}\n`);
    expect(t.stdin.writableEnded).toBe(true);
    expect(t.hasHandler()).toBe(false);
  });

  it("marks a result interim while a steer waits, then ends on the next result", async () => {
    const t = setup();
    t.steering.attach(t.stdin, "first");
    const receipt = t.send("late");
    const steer = t.lines[1]!;
    t.emit(result);
    expect(JSON.parse(t.out.at(-1)!)).toEqual({ ...result, openclaw_interim_result: true });
    expect(t.stdin.writableEnded).toBe(false);
    t.emit(lifecycle(steer.uuid, "started"));
    await expect(receipt).resolves.toBe(true);
    t.emit(result);
    expect(JSON.parse(t.out.at(-1)!)).toEqual(result);
    expect(t.stdin.writableEnded).toBe(true);
  });

  it("accepts the replayed user row on builds without lifecycle records", async () => {
    const t = setup();
    t.steering.attach(t.stdin, "first");
    const receipt = t.send("steer");
    t.emit({ type: "user", isReplay: true, uuid: t.lines[1]!.uuid, message: { content: "steer" } });
    await expect(receipt).resolves.toBe(true);
  });

  it("answers false when Claude refuses the input or the process ends first", async () => {
    const t = setup();
    t.steering.attach(t.stdin, "first");
    const refused = t.send("one");
    t.emit(lifecycle(t.lines[1]!.uuid, "discarded"));
    await expect(refused).resolves.toBe(false);
    const orphaned = t.send("two");
    t.steering.close();
    await expect(orphaned).resolves.toBe(false);
    await expect(t.send("three")).resolves.toBe(false);
    expect(t.lines).toHaveLength(3);
  });

  it("rejects input before the process starts and after the terminal result", async () => {
    const t = setup();
    await expect(t.send("early")).resolves.toBe(false);
    t.steering.attach(t.stdin, "first");
    t.emit(result);
    await expect(t.send("after")).resolves.toBe(false);
    expect(t.lines).toHaveLength(1);
  });

  it("forwards only whole lines and flushes the rest at exit", () => {
    const t = setup();
    t.steering.attach(t.stdin, "first");
    const line = `${JSON.stringify({ type: "assistant", message: { content: "hi" } })}\n`;
    expect(t.steering.filter(Buffer.from(line.slice(0, 10))).toString()).toBe("");
    expect(t.steering.filter(Buffer.from(line.slice(10))).toString()).toBe(line);
    expect(t.steering.filter(Buffer.from('{"type":"x"')).toString()).toBe("");
    expect(t.steering.flush().toString()).toBe('{"type":"x"');
  });

  it("splits multibyte characters across chunks without corrupting them", () => {
    const t = setup();
    const bytes = Buffer.from(`${JSON.stringify({ type: "assistant", text: "héllo 🙂" })}\n`);
    const cut = bytes.indexOf(0xf0) + 2;
    const first = t.steering.filter(bytes.subarray(0, cut));
    const second = t.steering.filter(bytes.subarray(cut));
    expect(Buffer.concat([first, second]).equals(bytes)).toBe(true);
  });
});
