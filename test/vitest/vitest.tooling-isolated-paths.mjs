// Tooling tests that need fresh module or process state instead of shared workers.
export const toolingIsolatedTestFiles = [
  // Personal account authority uses the host-owned shared-state broker.
  // The real migration owner acquires maintenance authority through the main-thread broker.
  // The admitted Browser fixture mutates the global runtime config snapshot.
  // Shipped updater composition belongs to the manual/full-release tooling tier.
  // Sibling threads can fork and retain this fixture's listener sockets until exec.
  "test/helpers/openclaw-test-instance.acquisition.test.ts",
  "test/plugins/bundled-provider-auth-literal-parity.test.ts",
  "test/plugins/bundled-provider-auth-literal-parity.2.test.ts",
  "test/plugins/bundled-provider-auth-literal-parity.3.test.ts",
  "test/scripts/managed-child-process.drain.test.ts",
  "test/scripts/managed-child-process.termination.test.ts",
];

const toolingIsolatedTestFileSet = new Set(toolingIsolatedTestFiles);

export function isToolingIsolatedTestFile(value) {
  return toolingIsolatedTestFileSet.has(value.replaceAll("\\", "/"));
}
