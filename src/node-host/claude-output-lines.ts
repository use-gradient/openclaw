/** Line-by-line filtering of a Claude CLI stream-json stdout on the node, before forwarding. */
import { StringDecoder } from "node:string_decoder";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { normalizeClaudeCliStreamJsonRecord } from "../agents/cli-output-echoed-binary.js";

// Echoed screenshots and PDFs reach several MiB per line; longer lines pass through unread.
const MAX_BUFFERED_LINE_CHARS = 32 * 1024 * 1024;

/**
 * Claude echoes every image or PDF it reads as base64, often MiBs per line. The Gateway drops
 * those bytes before it parses (normalizeClaudeCliStreamJsonRecord); drop them here instead so
 * they never cross the node connection or count toward the node's output cap.
 */
export function omitClaudeEchoedBinary(line: string): string {
  if (!line.includes('"base64"')) {
    return line;
  }
  const record = safeParseJsonRecord(line);
  return (record && normalizeClaudeCliStreamJsonRecord(record)?.line) ?? line;
}

/** Splits raw stdout into whole lines, transforms each, and returns the bytes to forward. */
export function createClaudeOutputLines(transform: (line: string) => string) {
  let lineBuffer = "";
  let passthrough = false;
  const decoder = new StringDecoder("utf8");
  return {
    filter(raw: Buffer): Buffer {
      let text = decoder.write(raw);
      let out = "";
      while (text) {
        if (passthrough) {
          const newline = text.indexOf("\n");
          if (newline < 0) {
            out += text;
            break;
          }
          out += text.slice(0, newline + 1);
          text = text.slice(newline + 1);
          passthrough = false;
          continue;
        }
        lineBuffer += text;
        text = "";
        for (
          let newline = lineBuffer.indexOf("\n");
          newline >= 0;
          newline = lineBuffer.indexOf("\n")
        ) {
          out += `${transform(lineBuffer.slice(0, newline))}\n`;
          lineBuffer = lineBuffer.slice(newline + 1);
        }
        // Only stream-json records are held until their newline; other output (and a record
        // too long to hold) flows through at once.
        if (
          lineBuffer &&
          (lineBuffer.length > MAX_BUFFERED_LINE_CHARS || !lineBuffer.trimStart().startsWith("{"))
        ) {
          if (lineBuffer.trimStart()) {
            out += lineBuffer;
            lineBuffer = "";
            passthrough = true;
          }
        }
      }
      return Buffer.from(out, "utf8");
    },
    /** Stdout ended: whatever partial line is left. */
    flush(): Buffer {
      const partial = !passthrough;
      const rest = partial ? `${lineBuffer}${decoder.end()}` : decoder.end();
      lineBuffer = "";
      passthrough = false;
      return Buffer.from(rest && partial ? transform(rest) : rest, "utf8");
    },
  };
}
