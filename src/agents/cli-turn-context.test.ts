import { describe, expect, it } from "vitest";
import { RUNTIME_CONTEXT_HEADER } from "../llm/types.js";
import { stripCliAppendedTurnContext } from "./cli-turn-context.js";

describe("stripCliAppendedTurnContext", () => {
  it("drops delivery guidance appended to a node-placed prompt", () => {
    expect(
      stripCliAppendedTurnContext(
        "remove the clinical spending portion\n\nThis turn has no current conversation. Reply normally in your final assistant message; OpenClaw delivers your final response automatically to the caller.",
      ),
    ).toBe("remove the clinical spending portion");
  });

  it("drops runtime context and keeps everything the user wrote", () => {
    expect(
      stripCliAppendedTurnContext(
        `first line\n\nsecond paragraph\n\n${RUNTIME_CONTEXT_HEADER}\nfacts`,
      ),
    ).toBe("first line\n\nsecond paragraph");
  });

  it("leaves ordinary text alone", () => {
    expect(stripCliAppendedTurnContext("This turn has no current conversation.")).toBe(
      "This turn has no current conversation.",
    );
    expect(stripCliAppendedTurnContext("just a message")).toBe("just a message");
  });
});
