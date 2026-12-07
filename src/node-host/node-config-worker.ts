import { SqliteWorkerError } from "../infra/sqlite-worker-contract.js";
import {
  createSqliteWorkerOperationAdmission,
  type SqliteWorkerAdmissionFactory,
} from "../infra/sqlite-worker-operation-admission.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerOperations } from "../state/openclaw-state-worker-contract.js";
import { runOpenClawStateWorkerOperation } from "../state/openclaw-state-worker-store.js";
import type { WorkerOperations } from "../state/worker-operation-registry.js";
import type { nodeConfigOperations } from "./node-config.worker.js";

type NodeConfigWorkerOperations = WorkerOperations<typeof nodeConfigOperations>;

/** Runs node host config writes through the shared state worker. */
export class NodeConfigWorker {
  constructor(private readonly options: { env?: NodeJS.ProcessEnv; path?: string }) {}

  async execute<Key extends keyof NodeConfigWorkerOperations>(command: {
    type: Key;
    input: OpenClawStateWorkerOperations[Key]["input"];
  }): Promise<OpenClawStateWorkerOperations[Key]["output"]> {
    const prepared = structuredClone(command);
    const context = captureOpenClawStateWorkerContext(this.options);
    let uncertain: SqliteWorkerError | undefined;
    const assertCurrent = () => {
      if (uncertain) {
        throw uncertain;
      }
    };
    const createAdmission: SqliteWorkerAdmissionFactory = (retained) => {
      void retained.settled.then((settlement) => {
        if (settlement.kind === "unknown") {
          uncertain ??= Object.assign(
            new SqliteWorkerError("Node config transaction outcome is unknown", "outcome-unknown"),
            { cause: settlement.error },
          );
        }
      });
      const admission = createSqliteWorkerOperationAdmission((_request, grant) => grant());
      return { nativeLocations: [context.admission.databasePath], admission };
    };
    return await runOpenClawStateWorkerOperation(context, (scope) => scope.execute(prepared), {
      assertCurrent,
      createAdmission,
    });
  }
}
