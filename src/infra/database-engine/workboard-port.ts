import { resolvePluginPortRoots } from "./plugin-port-roots.js";
import type { DatabasePortProvider } from "./port-descriptor.js";

export const workboardPortProvider: DatabasePortProvider = {
  id: "workboard",
  matchesSqlite: (tables) => tables.has("workboard_schema_migrations"),
  resolveRoots: (context) => resolvePluginPortRoots(context, "workboard"),
};
