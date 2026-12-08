export const databaseWorkerExtensionTestRoots = [
  "extensions/logbook",
  "extensions/memory-core",
  "extensions/skill-workshop",
  "extensions/team-reports",
  "extensions/workboard",
];

export const databaseWorkerExtensionTestFiles = [
  // Host exec reads the shared secret store through the main-thread broker.
  // Provider-owned embedding auth resolves shared-store ownership through the host broker.
  // Runtime auth health reads admit the host-owned shared-state broker.
  // Async command auth reaches the host-owned shared-state broker.
  "extensions/device-pair/notify.test.ts",
];

export function isDatabaseWorkerExtensionRoot(root) {
  return databaseWorkerExtensionTestRoots.includes(root);
}
