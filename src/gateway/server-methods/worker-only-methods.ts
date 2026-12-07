/**
 * Methods that only work with a cloud-worker environment service. This Gateway never hosts
 * worker environments, so their handlers stay registered for the method contract but are never
 * advertised or dispatched.
 */
const WORKER_ONLY_GATEWAY_METHODS = new Set<string>([
  "environments.create",
  "environments.destroy",
  "sessions.dispatch",
  "sessions.reclaim",
  "sessions.move",
  "desktop.launch",
  "worker.desktop.observe",
  "worker.desktop.launch",
]);

export function isWorkerOnlyGatewayMethod(method: string): boolean {
  return WORKER_ONLY_GATEWAY_METHODS.has(method) || method.startsWith("environments.session.");
}
