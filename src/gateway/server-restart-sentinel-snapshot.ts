import type { DeliveryQueueStateContext } from "../infra/delivery-queue-state-context.js";
import { readRestartSentinel } from "../infra/restart-sentinel.js";
import { assertNoRetiredRestartSentinelFiles } from "../infra/state-migrations.restart-sentinel.js";

export async function readRestartSentinelStartupSnapshot(params: {
  context: DeliveryQueueStateContext;
  shouldRun?: () => boolean;
}) {
  if (params.shouldRun?.() === false) {
    return null;
  }
  const env = params.context.workerContext.environment;
  assertNoRetiredRestartSentinelFiles(env.OPENCLAW_STATE_DIR);
  const sentinel = await readRestartSentinel(env);
  if (!sentinel || params.shouldRun?.() === false) {
    return null;
  }
  return { sentinel };
}
