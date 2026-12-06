/** Same-turn user input (steering) for a Claude CLI turn running on a headless node. */
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import type { ManagedRunStdin } from "../process/supervisor/types.js";

// Longer lines (large tool output) pass through unread; receipts and results are small.
const MAX_TRACKED_LINE_CHARS = 4 * 1024 * 1024;
const INTERIM_RESULT_FIELD = '"openclaw_interim_result":true,';

export function claudeStreamUserLine(text: string, uuid: string): string {
  return `${JSON.stringify({
    type: "user",
    message: { role: "user", content: text },
    parent_tool_use_id: null,
    uuid,
  })}\n`;
}

/** Claude runs with stream-json input and reports each user message it takes. */
export function withClaudeSteeringArgs(argv: readonly string[]): string[] {
  const result = [...argv];
  const inputFormat = result.indexOf("--input-format");
  if (inputFormat >= 0) {
    result.splice(inputFormat, 2);
  }
  result.push("--input-format", "stream-json");
  for (const flag of ["--replay-user-messages", "--verbose"]) {
    if (!result.includes(flag)) {
      result.push(flag);
    }
  }
  return result;
}

/**
 * Owns the open stdin of one Claude turn and filters its stdout.
 *
 * Steered text is written as a stream-json user message with its own uuid. Its receipt is
 * Claude's `command_lifecycle` record for that uuid (`started`/`completed`), or the replayed
 * user row on builds without lifecycle records; `cancelled`, `discarded`, `refused` or the
 * process ending first answer false, so the Gateway delivers the message as the next turn.
 *
 * A `result` while a steered message is still waiting is not the end: Claude runs the waiting
 * message as one more turn in this process. That result is forwarded marked
 * `openclaw_interim_result`, as the Gateway-local Claude runtime does. The first result with
 * nothing waiting is terminal: stdin closes and no more input is accepted.
 */
export function createClaudeSteering(params: {
  setInputHandler: (handler: ((text: string) => Promise<boolean>) | undefined) => void;
  rewrite?: (text: string) => string;
}) {
  let stdin: ManagedRunStdin | undefined;
  let ended = false;
  let steered = 0;
  const waiting = new Map<string, (accepted: boolean) => void>();
  let lineBuffer = "";
  let passthrough = false;
  const decoder = new StringDecoder("utf8");
  const rewrite = params.rewrite ?? ((text: string) => text);

  const writable = () => Boolean(stdin && !stdin.writableEnded && stdin.destroyed !== true);
  const settle = (uuid: unknown, accepted: boolean) => {
    if (typeof uuid !== "string") {
      return;
    }
    const resolve = waiting.get(uuid);
    if (resolve) {
      waiting.delete(uuid);
      resolve(accepted);
    }
  };
  const end = () => {
    if (ended) {
      return;
    }
    ended = true;
    params.setInputHandler(undefined);
    for (const uuid of waiting.keys()) {
      settle(uuid, false);
    }
    if (writable()) {
      stdin!.end();
    }
  };
  params.setInputHandler(async (text) => {
    if (ended || !writable()) {
      return false;
    }
    const uuid = randomUUID();
    const receipt = new Promise<boolean>((resolve) => {
      waiting.set(uuid, resolve);
    });
    stdin!.write(claudeStreamUserLine(rewrite(text), uuid));
    steered += 1;
    return await receipt;
  });

  const filterLine = (line: string): string => {
    if (!line.includes('"type"')) {
      return line;
    }
    const record = safeParseJsonRecord(line);
    if (!record) {
      return line;
    }
    if (record.type === "command_lifecycle") {
      if (record.state === "started" || record.state === "completed") {
        settle(record.command_uuid, true);
      } else if (
        record.state === "cancelled" ||
        record.state === "discarded" ||
        record.state === "refused"
      ) {
        settle(record.command_uuid, false);
      }
    } else if (record.type === "user" && record.isReplay === true) {
      settle(record.uuid, true);
    } else if (record.type === "result" && !ended) {
      if (waiting.size > 0) {
        return line.replace(/^\s*\{/u, `{${INTERIM_RESULT_FIELD}`);
      }
      end();
    }
    return line;
  };

  return {
    /** The process is running: write the turn's opening message. */
    attach(nextStdin: ManagedRunStdin | undefined, openingText: string) {
      stdin = nextStdin;
      if (!writable()) {
        end();
        return;
      }
      stdin!.write(claudeStreamUserLine(openingText, randomUUID()));
    },
    /** Raw Claude stdout in, the bytes to forward out (whole lines). */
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
          out += `${filterLine(lineBuffer.slice(0, newline))}\n`;
          lineBuffer = lineBuffer.slice(newline + 1);
        }
        if (lineBuffer.length > MAX_TRACKED_LINE_CHARS) {
          out += lineBuffer;
          lineBuffer = "";
          passthrough = true;
        }
      }
      return Buffer.from(out, "utf8");
    },
    /** Stdout ended: whatever partial line is left. */
    flush(): Buffer {
      const rest = passthrough ? decoder.end() : `${lineBuffer}${decoder.end()}`;
      lineBuffer = "";
      return Buffer.from(rest ? filterLine(rest) : "", "utf8");
    },
    /** The process ended or the invocation is closing. */
    close: end,
    get stats() {
      return { steered, waiting: waiting.size, ended };
    },
  };
}
