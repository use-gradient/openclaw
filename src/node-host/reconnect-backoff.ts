/**
 * Node hosts that resume from suspension (for example MicroVMs) always find their Gateway socket
 * gone; the default 1 s first retry then dominates their wake time. Operators can tighten it.
 *   OPENCLAW_NODE_RECONNECT_INITIAL_MS  first retry delay (default 1000)
 *   OPENCLAW_NODE_RECONNECT_MAX_MS      backoff cap (default 30000)
 */
export function resolveNodeReconnectBackoff(
  env: NodeJS.ProcessEnv = process.env,
): { initialMs?: number; maxMs?: number } | undefined {
  const read = (name: string) => {
    const raw = env[name]?.trim();
    if (!raw || !/^\d+$/.test(raw)) {
      return undefined;
    }
    const value = Number(raw);
    return value > 0 ? value : undefined;
  };
  const initialMs = read("OPENCLAW_NODE_RECONNECT_INITIAL_MS");
  const maxMs = read("OPENCLAW_NODE_RECONNECT_MAX_MS");
  return initialMs === undefined && maxMs === undefined ? undefined : { initialMs, maxMs };
}
