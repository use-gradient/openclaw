import { describe, expect, it } from "vitest";
import { createClaudeOutputLines, omitClaudeEchoedBinary } from "./claude-output-lines.js";

describe("createClaudeOutputLines", () => {
  it("holds a JSON record until its newline and flushes the rest at exit", () => {
    const lines = createClaudeOutputLines((line) => line.toUpperCase());
    expect(lines.filter(Buffer.from('{"a"')).toString()).toBe("");
    expect(lines.filter(Buffer.from(':1}\n{"b"')).toString()).toBe('{"A":1}\n');
    expect(lines.flush().toString()).toBe('{"B"');
  });

  it("passes other output through at once, untransformed", () => {
    const lines = createClaudeOutputLines((line) => line.toUpperCase());
    expect(lines.filter(Buffer.from("ready")).toString()).toBe("ready");
    expect(lines.filter(Buffer.from(" now\n{}\n")).toString()).toBe(" now\n{}\n");
  });

  it("keeps multibyte characters split across chunks intact", () => {
    const lines = createClaudeOutputLines((line) => line);
    const bytes = Buffer.from(`${JSON.stringify({ type: "assistant", text: "héllo 🙂" })}\n`);
    const cut = bytes.indexOf(0xf0) + 2;
    const out = Buffer.concat([
      lines.filter(bytes.subarray(0, cut)),
      lines.filter(bytes.subarray(cut)),
    ]);
    expect(out.equals(bytes)).toBe(true);
  });
});

describe("omitClaudeEchoedBinary", () => {
  it("drops echoed image bytes and leaves other lines untouched", () => {
    const data = "A".repeat(3 * 1024 * 1024);
    const image = { type: "image", source: { type: "base64", media_type: "image/png", data } };
    const line = JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: [image] }],
      },
    });
    const out = omitClaudeEchoedBinary(line);
    expect(out.length).toBeLessThan(1_000);
    expect(JSON.parse(out).message.content[0]).toMatchObject({
      type: "tool_result",
      tool_use_id: "t1",
      content: [
        { type: "image", omitted: true, source: { type: "base64", media_type: "image/png" } },
      ],
    });
    const plain = JSON.stringify({ type: "assistant", message: { content: "base64 is a word" } });
    expect(omitClaudeEchoedBinary(plain)).toBe(plain);
  });
});
