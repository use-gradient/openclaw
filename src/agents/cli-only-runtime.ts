/** This build runs agent turns only through the claude-cli backend. */
export const CLI_ONLY_RUNTIME_MESSAGE = "only claude-cli is supported in this build";

/** Error for any path that would have run the removed embedded (API-model) runner. */
export function createCliOnlyRuntimeError(): Error {
  return new Error(CLI_ONLY_RUNTIME_MESSAGE);
}
