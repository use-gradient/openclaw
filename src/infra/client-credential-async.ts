import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { enqueueKeyedTask } from "../plugin-sdk/keyed-async-queue.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { getOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-maintenance-context.js";
import type {
  ClientCredentialOperation,
  ClientCredentialResult,
} from "./client-credential-store.js";
import { resolveDatabasePathKey } from "./sqlite-worker-identity.js";

type CredentialStore = typeof import("./client-credential-store.js");
type OperationOptions = { signal?: AbortSignal; assertCurrent?: () => void };

const queues = resolveGlobalSingleton(
  Symbol.for("openclaw.clientCredentialOperations"),
  () => new Map<string, Promise<void>>(),
);

/** Run one credential operation, routing to the app when it owns this root. */
export async function runClientCredentialOperationAsync(
  env: NodeJS.ProcessEnv,
  operation: ClientCredentialOperation,
  options: OperationOptions = {},
): Promise<ClientCredentialResult> {
  return runClientCredentialTask(
    env,
    operation,
    (result) => result,
    (store, storeEnv) =>
      store.runClientCredentialOperation(storeEnv, operation, {
        inspect: !store.isClientCredentialMutation(operation),
      }),
    options,
  );
}

/**
 * Admit the local store and report whether its metadata needs an upgrade. A store that
 * needs migration throws ClientCredentialMigrationRequiredError.
 */
export async function prepareClientCredentialStoreAsync(
  env: NodeJS.ProcessEnv,
): Promise<"ready" | "upgrade"> {
  return runClientCredentialTask(
    env,
    { kind: "identity.read", identity_key: "primary" },
    () => "ready" as const,
    (store, storeEnv) => {
      using owner = store.openClientCredentialCustody(storeEnv);
      return owner?.needsMetadataUpgrade ? "upgrade" : "ready";
    },
  );
}

async function runClientCredentialTask<T>(
  env: NodeJS.ProcessEnv,
  appOperation: ClientCredentialOperation,
  fromApp: (result: ClientCredentialResult) => T,
  offline: (store: CredentialStore, storeEnv: NodeJS.ProcessEnv) => T,
  options: OperationOptions = {},
): Promise<T> {
  const assertCurrent = () => {
    options.signal?.throwIfAborted();
    options.assertCurrent?.();
  };
  assertCurrent();
  // Aliases share one canonical queue; resolving synchronously keeps invocation order.
  const root = resolveDatabasePathKey(path.resolve(resolveStateDir(env)));
  const appEnv = {
    HOME: env.HOME,
    USERPROFILE: env.USERPROFILE,
    OPENCLAW_PROFILE: env.OPENCLAW_PROFILE,
    OPENCLAW_STATE_DIR: root,
  };
  return enqueueKeyedTask({
    tails: queues,
    key: root,
    task: async () => {
      assertCurrent();
      const maintenance = getOpenClawDatabaseMaintenanceScope();
      if (maintenance?.ownsSchemaMaintenance) {
        maintenance.assertAdmission();
      } else {
        const { requestClientCredentialsFromApp } = await import("./client-credential-ipc.js");
        assertCurrent();
        const result = await requestClientCredentialsFromApp(
          appEnv,
          appOperation,
          options.signal,
          assertCurrent,
        );
        assertCurrent();
        if (result) {
          return fromApp(result);
        }
      }
      // An uncertain app dispatch is terminal. Offline custody requires no app
      // request, a definite predispatch refusal, or held maintenance admission.
      // Token-only Gateway clients never load the local store.
      const [store, { updateDoctorMigrationContext }] = await Promise.all([
        import("./client-credential-store.js"),
        import("./update-doctor-migration-context.js"),
      ]);
      assertCurrent();
      try {
        // Credential operations are never attributed to an updater's Doctor migration.
        return updateDoctorMigrationContext.exit(() =>
          offline(store, { OPENCLAW_STATE_DIR: root }),
        );
      } catch (error) {
        if (store.isClientCredentialBusyError(error)) {
          throw new Error("Client credentials are busy; retry after the current owner finishes.", {
            cause: error,
          });
        }
        throw error;
      }
    },
  });
}
