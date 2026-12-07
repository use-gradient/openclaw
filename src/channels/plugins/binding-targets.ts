import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ConfiguredBindingResolution } from "./binding-types.js";

/** No stateful binding target drivers remain; an unbound route needs no preparation. */
export async function ensureConfiguredBindingTargetReady(params: {
  assertActive?: () => void;
  cfg: OpenClawConfig;
  bindingResolution: ConfiguredBindingResolution | null;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!params.bindingResolution) {
    return { ok: true };
  }
  return {
    ok: false,
    error: `Configured binding target driver unavailable: ${params.bindingResolution.statefulTarget.driverId}`,
  };
}
