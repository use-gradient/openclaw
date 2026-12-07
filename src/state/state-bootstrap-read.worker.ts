import { type EngineConnection } from "../infra/sql-connection.js";
import { inspectOpenClawStateOwnershipFromDatabase } from "./openclaw-state-ownership.js";

export const stateBootstrapReadOperations = {
  "stateBootstrap.ownership": (input: { pathname: string }, db: EngineConnection) => ({
    type: "stateBootstrap.ownership" as const,
    ownership: inspectOpenClawStateOwnershipFromDatabase(db, input.pathname),
  }),
};
