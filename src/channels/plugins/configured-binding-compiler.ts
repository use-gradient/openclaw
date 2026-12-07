import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { CompiledConfiguredBinding } from "./binding-types.js";
import type { ChannelId } from "./types.public.js";

/** Configured stateful bindings were ACP-only; none compile without the ACP runtime. */
export function resolveCompiledBindingRegistry(
  _cfg: OpenClawConfig,
): Map<ChannelId, CompiledConfiguredBinding[]> {
  return new Map();
}
