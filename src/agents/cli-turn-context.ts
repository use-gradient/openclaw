import { RUNTIME_CONTEXT_HEADER } from "../llm/types.js";

/**
 * Openings of the blocks OpenClaw appends after the user's text when the turn context cannot
 * travel privately (for example a Claude turn placed on a paired node): runtime context and the
 * visible-reply delivery guidance from buildHarnessVisibleReplyGuidance.
 */
const APPENDED_TURN_CONTEXT_OPENINGS = [
  RUNTIME_CONTEXT_HEADER,
  "This turn has no current conversation.",
  "Visible source replies are not automatically delivered for this run.",
  "No source-conversation reply can be sent from this turn.",
  "Use `message` with `final=false` for progress.",
  "For the current source conversation, reply normally in your final assistant message;",
];

/** The user's text without OpenClaw's own appended turn context (comparison only). */
export function stripCliAppendedTurnContext(text: string): string {
  let cut = -1;
  for (const opening of APPENDED_TURN_CONTEXT_OPENINGS) {
    const index = text.indexOf(`\n\n${opening}`);
    if (index >= 0 && (cut < 0 || index < cut)) {
      cut = index;
    }
  }
  return cut >= 0 ? text.slice(0, cut) : text;
}
