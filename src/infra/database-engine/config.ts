import type { OpenClawConfig } from "../../config/types.js";
import { resolveDatabaseFamilyEngines } from "./registry.js";
import type { DatabaseEngineInput, DatabaseEngineSelection } from "./types.js";
export type { DatabaseEngineInput } from "./types.js";

/** SQLite is the only engine, so no store carries external connection input. */
export async function resolveDatabaseEngineInput(
  _config: OpenClawConfig,
  _env: NodeJS.ProcessEnv = process.env,
): Promise<DatabaseEngineInput> {
  return undefined;
}

export async function resolveDatabaseEngineSelection(
  config: OpenClawConfig,
  _env: NodeJS.ProcessEnv = process.env,
): Promise<DatabaseEngineSelection> {
  return Object.freeze({ effectiveEngines: Object.freeze(resolveDatabaseFamilyEngines(config)) });
}
