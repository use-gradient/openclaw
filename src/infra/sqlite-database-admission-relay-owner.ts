import { AsyncLocalStorage } from "node:async_hooks";
import { MessageChannel, receiveMessageOnPort } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { StateDatabaseAdmissionPendingError } from "./gateway-state-owner-errors.js";
import {
  resolveIdentityPathViaExistingAncestor,
  resolveIdentityPathViaExistingAncestorSync,
} from "./path-existence.js";
import {
  installSqliteDatabaseAdmissions,
  prepareSqliteDatabaseAdmission,
  prepareSqliteDatabaseAdmissionAsync,
  retainPreparedSqliteDatabaseAdmissionLocation,
  readSqliteDatabaseAdmissions,
} from "./sqlite-database-admission.js";
import {
  readSqliteWorkerAdmissionDecision,
  SqliteWorkerError,
  type SqliteWorkerAdmissionRequest,
  type SqliteWorkerAdmissionHandler as AdmissionHandler,
  type SqliteWorkerDatabaseAuthority as DatabaseAuthority,
} from "./sqlite-worker-contract.js";
import {
  SQLITE_COLD_ADMISSION_PENDING,
  createSqliteDatabaseAdmissionReplies,
  exchangeDatabaseAdmissions,
  getSqliteDatabaseAdmissionUpstream,
  withSqliteDatabaseAdmissionWait,
} from "./sqlite-worker-database-admission-relay.js";
import { recordWorkerAuthorityMessage } from "./worker-message-metrics.js";

const REQUESTED = 0;
const GRANTED = 1;
const REFUSED = 2;

type AdmissionFailureSource = "authority" | "domain" | "protocol";

export type SqliteDatabaseAdmissionRelay = ReturnType<typeof createSqliteDatabaseAdmissionRelay>;

/** Task lifetime channels relay a broker's creation grant without acquiring database authority. */
export function createSqliteDatabaseAdmissionRelay(assertCurrent: () => void) {
  return createOperationAdmission(
    () => {
      throw new Error("Worker format facts do not grant database authority");
    },
    undefined,
    assertCurrent,
  );
}

/**
 * A task worker's private operation port. The worker opens databases through it, so this
 * owner answers its database-file admissions; `receiveBridged` takes the worker's stage
 * requests and receipts for the in-process operation owner.
 */
export function createSqliteWorkerPortAdmission(receiveBridged: (wire: unknown) => boolean) {
  return createOperationAdmission(
    () => {
      throw new Error("Task worker stages are decided by their in-process owner");
    },
    undefined,
    undefined,
    undefined,
    receiveBridged,
  );
}

function createOperationAdmission(
  admit: AdmissionHandler,
  attachment?: unknown,
  assertRelayCurrent?: () => void,
  prepare?: (request: SqliteWorkerAdmissionRequest) => Promise<void>,
  receiveBridged?: (wire: unknown) => boolean,
) {
  // Closed Node ports retain their creation context; only the carrier is context-free.
  const { port1, port2 } = runInDetachedAsyncContext(() => new MessageChannel());
  let callbacks:
    | {
        admit: typeof admit;
        prepare: typeof prepare;
        assertRelayCurrent: typeof assertRelayCurrent;
        inOwnerContext: ReturnType<typeof AsyncLocalStorage.snapshot>;
      }
    | undefined = {
    admit,
    prepare,
    assertRelayCurrent,
    inOwnerContext: AsyncLocalStorage.snapshot(),
  };
  // Only accepted broker creation attaches filesystem completion to its decision.
  const decisions = new Map<Int32Array, Promise<void> | undefined>();
  let finishing: Promise<void> | undefined;
  const databaseReplies = createSqliteDatabaseAdmissionReplies();
  const cleanupFailures: unknown[] = [];
  let closed = false;
  let samplePayload: boolean | undefined;
  let observeRequest: ((request: SqliteWorkerAdmissionRequest) => void) | undefined;
  let failure: { error: unknown; source: AdmissionFailureSource } | undefined;
  let databaseAuthority:
    | (DatabaseAuthority & { lease?: ReturnType<DatabaseAuthority["acquireSchema"]> })
    | undefined;
  const recordFailure = (error: unknown, source: AdmissionFailureSource) => {
    // A handled domain refusal cannot hide a later loss of physical custody or protocol failure.
    if (!failure || (failure.source === "domain" && source !== "domain")) {
      failure = { error, source };
    }
  };
  const refuse = (decision: Int32Array, error: unknown, source: AdmissionFailureSource) => {
    if (Atomics.compareExchange(decision, 0, REQUESTED, REFUSED) === REQUESTED) {
      recordFailure(error, source);
      Atomics.notify(decision, 0);
    } else if (Atomics.load(decision, 0) === GRANTED) {
      cleanupFailures.push(error);
    }
  };
  // Relays never carry native commit receipts.
  const receipts = {
    committed: undefined as { facts: unknown } | undefined,
    settlement: undefined as { kind: "completed" | "unknown" } | undefined,
    observingCommit: false,
    receive: (_message: unknown) => false,
    finish: (_outcome?: "not-entered") => {},
  };
  const receive = (wire: unknown) => {
    // Reentrant finish releases the owner record, not an already-running callback frame.
    const currentCallbacks = callbacks;
    const metric = isRecord(wire) ? wire : undefined;
    samplePayload = recordWorkerAuthorityMessage(metric, admission.requestClass, samplePayload);
    if (metric?.kind === "sqlite-database-admissions") {
      const received = databaseReplies.receive(
        metric,
        admission,
        currentCallbacks?.inOwnerContext,
        (error) => recordFailure(error, "protocol"),
      );
      if (!received) {
        return;
      }
      const {
        message,
        decision,
        deadlineAtMs,
        observedLocation,
        assertWaiting,
        publishFacts,
        failFacts,
        finishFacts,
      } = received;
      let coldOpenPath: string | undefined;
      let preparing = false;
      try {
        assertWaiting();
        if (closed || !currentCallbacks) {
          throw new SqliteWorkerError("SQLite worker admission is closed", "closed");
        }
        const assertRelayCreation =
          message.create === "admitted" ? currentCallbacks.assertRelayCurrent : undefined;
        if (message.create === "admitted" && !assertRelayCreation) {
          throw new SqliteWorkerError("SQLite creation relay is not admitted", "closed");
        }
        const admissions = readSqliteDatabaseAdmissions(message.admissions);
        if (!admissions) {
          throw new SqliteWorkerError("SQLite admission facts request is invalid", "unavailable");
        }
        // The paired registry owns these records; sharing them grants no database authority.
        installSqliteDatabaseAdmissions(admissions);
        const authority = databaseAuthority;
        const expected = authority?.databaseIdentity;
        const expectedIdentity =
          expected &&
          (message.location === expected.databasePath ||
            message.location === authority.databasePath)
            ? expected
            : undefined;
        const upstream = getSqliteDatabaseAdmissionUpstream();
        if (!upstream) {
          const location = message.location;
          // Without a creation owner, this can observe an existing file but cannot create one.
          const createRequest = authority || assertRelayCreation ? message.create : undefined;
          if (
            !location ||
            (!createRequest &&
              retainPreparedSqliteDatabaseAdmissionLocation(
                location,
                expectedIdentity,
                observedLocation,
              ))
          ) {
            publishFacts(admissions);
            return;
          }
          const assertCurrent = () => {
            assertWaiting();
            if (closed || callbacks !== currentCallbacks || databaseAuthority !== authority) {
              throw new SqliteWorkerError("SQLite worker admission is closed", "closed");
            }
            currentCallbacks.inOwnerContext(() => {
              authority?.assertRequest?.();
              assertRelayCreation?.();
            });
          };
          decisions.set(decision, undefined);
          preparing = true;
          void currentCallbacks.inOwnerContext(async () => {
            try {
              await prepareSqliteDatabaseAdmissionAsync({
                location,
                expectedIdentity,
                observedLocation,
                assertCurrent,
                ...(createRequest
                  ? {
                      create: {
                        async authorize(creationLocation: string) {
                          assertCurrent();
                          if (createRequest === "admitted") {
                            return;
                          }
                          const assertCreate = authority?.assertCreate?.bind(authority);
                          const prepareCreate = authority?.prepareCreate?.bind(authority);
                          if (!authority || !assertCreate) {
                            throw new SqliteWorkerError(
                              "SQLite worker file creation requires host authority",
                              "closed",
                            );
                          }
                          if (
                            authority.coldOpenPath &&
                            (await resolveIdentityPathViaExistingAncestor(
                              authority.coldOpenPath,
                            )) === creationLocation
                          ) {
                            coldOpenPath = authority.coldOpenPath;
                          }
                          assertCurrent();
                          currentCallbacks.inOwnerContext(() => authority.assertAccess());
                          if (prepareCreate) {
                            await currentCallbacks.inOwnerContext(prepareCreate, creationLocation);
                          } else {
                            currentCallbacks.inOwnerContext(assertCreate, creationLocation);
                          }
                          assertCurrent();
                          currentCallbacks.inOwnerContext(() => authority.assertAccess());
                          coldOpenPath = undefined;
                        },
                        retain(completion: Promise<void>) {
                          // The same waiting decision now also owns the submitted host effect.
                          decisions.set(decision, completion);
                          void completion.catch((error: unknown) => {
                            if (!cleanupFailures.includes(error)) {
                              cleanupFailures.push(error);
                            }
                          });
                        },
                      },
                    }
                  : {}),
              });
              assertCurrent();
              publishFacts(admissions);
            } catch (error) {
              failFacts(error, coldOpenPath);
            } finally {
              decisions.delete(decision);
              finishFacts();
            }
          });
          return;
        }
        let location = message.location;
        let create = false;
        if (
          message.location &&
          message.create &&
          !prepareSqliteDatabaseAdmission(message.location)
        ) {
          location = resolveIdentityPathViaExistingAncestorSync(message.location);
          const creationLocation = location;
          const creationAuthority = databaseAuthority;
          const assertCreate = creationAuthority?.assertCreate?.bind(creationAuthority);
          if (message.create === "admitted") {
            create = true;
          } else if (creationAuthority && assertCreate) {
            if (
              creationAuthority.coldOpenPath &&
              resolveIdentityPathViaExistingAncestorSync(creationAuthority.coldOpenPath) ===
                creationLocation
            ) {
              coldOpenPath = creationAuthority.coldOpenPath;
            }
            currentCallbacks.inOwnerContext(() => {
              creationAuthority.assertRequest?.();
              creationAuthority.assertAccess();
              assertCreate(creationLocation);
            });
            coldOpenPath = undefined;
            create = true;
          }
        }
        if (create && assertRelayCreation) {
          currentCallbacks.inOwnerContext(assertRelayCreation);
        }
        if (closed) {
          throw new SqliteWorkerError("SQLite worker admission is closed", "closed");
        }
        if (upstream.closed) {
          throw new SqliteWorkerError("SQLite admission upstream is closed", "closed");
        }
        // A descendant publication must reach the descriptor owner before its sibling opens.
        installSqliteDatabaseAdmissions(
          withSqliteDatabaseAdmissionWait({ deadlineAtMs, assertActive: assertWaiting }, () =>
            exchangeDatabaseAdmissions(
              upstream.port,
              admissions,
              location,
              create ? "admitted" : undefined,
              observedLocation,
            ),
          ),
        );
        publishFacts(admissions);
      } catch (error) {
        failFacts(error, coldOpenPath);
      } finally {
        if (!preparing) {
          finishFacts();
        }
      }
      return;
    }
    if (receiveBridged?.(wire) || receipts.receive(wire)) {
      return;
    }
    const receivedDecision = readSqliteWorkerAdmissionDecision(wire);
    if (!receivedDecision) {
      recordFailure(
        new SqliteWorkerError("SQLite worker admission request is invalid", "unavailable"),
        "protocol",
      );
      return;
    }
    const { decision, expired, request } = receivedDecision;
    if (expired()) {
      // The worker has abandoned this request; even policy preparation must not run late.
      return;
    }
    decisions.set(decision, undefined);
    try {
      // A queued fact may describe an earlier COMMIT; observing it never grants more work.
      if (observeRequest) {
        currentCallbacks?.inOwnerContext(observeRequest, request);
      }
    } catch (error) {
      refuse(decision, error, "domain");
      return;
    }
    if (closed || !currentCallbacks) {
      refuse(
        decision,
        new SqliteWorkerError("SQLite worker admission is closed", "closed"),
        "authority",
      );
      return;
    }
    const grant = (beforeRelease?: () => void) => {
      if (closed || expired() || Atomics.load(decision, 0) !== REQUESTED) {
        return false;
      }
      // Domain admission can reenter owner lifecycle before handing the native writer its grant.
      try {
        currentCallbacks.inOwnerContext(() => databaseAuthority?.assertAccess());
      } catch (error) {
        refuse(decision, error, "authority");
        return false;
      }
      if (closed || expired() || Atomics.load(decision, 0) !== REQUESTED) {
        return false;
      }
      beforeRelease?.();
      if (expired()) {
        return false;
      }
      const granted = Atomics.compareExchange(decision, 0, REQUESTED, GRANTED) === REQUESTED;
      if (granted) {
        Atomics.notify(decision, 0);
      }
      return granted;
    };
    let preparing = false;
    const finishDecision = () => {
      decisions.delete(decision);
      if (Atomics.load(decision, 0) === REQUESTED) {
        refuse(
          decision,
          new SqliteWorkerError("SQLite worker admission was not granted", "closed"),
          "domain",
        );
      }
    };
    let source: AdmissionFailureSource = "authority";
    try {
      currentCallbacks.inOwnerContext(() => {
        databaseAuthority?.assertRequest?.();
      });
      if (
        request.stage === "prepare" &&
        isRecord(request.facts) &&
        request.facts.kind === "schema-maintenance"
      ) {
        const authority = databaseAuthority;
        if (
          !authority ||
          typeof request.facts.databasePath !== "string" ||
          resolveIdentityPathViaExistingAncestorSync(request.facts.databasePath) !==
            authority.databasePath
        ) {
          throw new SqliteWorkerError(
            "SQLite schema maintenance target differs from its admitted database",
            "closed",
          );
        }
        currentCallbacks.inOwnerContext(() => {
          authority.lease ??= authority.acquireSchema();
          authority.assertAccess();
          authority.lease.assertCurrent();
          grant();
        });
      } else {
        source = "domain";
        const prepareRequest = currentCallbacks.prepare;
        if (prepareRequest) {
          preparing = true;
          void (async () => {
            try {
              await currentCallbacks.inOwnerContext(prepareRequest, request);
              if (!closed && !expired() && Atomics.load(decision, 0) === REQUESTED) {
                currentCallbacks.inOwnerContext(currentCallbacks.admit, request, grant);
              }
            } catch (error) {
              refuse(decision, error, "domain");
            } finally {
              finishDecision();
            }
          })();
          return;
        }
        currentCallbacks.inOwnerContext(currentCallbacks.admit, request, grant);
      }
    } catch (error) {
      if (
        error instanceof StateDatabaseAdmissionPendingError &&
        databaseAuthority?.coldOpenPath === error.databasePath &&
        !databaseAuthority.lease &&
        request.stage === "prepare" &&
        isRecord(request.facts) &&
        request.facts.kind === "schema-maintenance" &&
        typeof request.facts.databasePath === "string" &&
        resolveIdentityPathViaExistingAncestorSync(request.facts.databasePath) ===
          databaseAuthority.databasePath
      ) {
        // No schema lease or body has begun; let the cold-open owner's bounded
        // wait handle another process creating this database first.
        if (
          Atomics.compareExchange(decision, 0, REQUESTED, SQLITE_COLD_ADMISSION_PENDING) ===
          REQUESTED
        ) {
          Atomics.notify(decision, 0);
        }
      } else {
        refuse(decision, error, source);
      }
    } finally {
      // Async preparation retains its decision so finish() can refuse it immediately.
      if (!preparing) {
        finishDecision();
      }
    }
  };
  const receiveInOwnerContext = (message: unknown) =>
    callbacks ? callbacks.inOwnerContext(receive, message) : receive(message);
  port1.on("message", receiveInOwnerContext).unref();
  const drain = (first: ReturnType<typeof receiveMessageOnPort>) => {
    for (let queued = first; queued; queued = receiveMessageOnPort(port1)) {
      receive(queued.message);
    }
  };
  const service = () => {
    // Observers may inspect retained facts without recursively publishing the next receipt.
    if (receipts.observingCommit) {
      return;
    }
    const queued = receiveMessageOnPort(port1);
    if (queued) {
      // Callbacks restore this frame; each message still rechecks live authority.
      return callbacks ? callbacks.inOwnerContext(drain, queued) : drain(queued);
    }
  };
  const admission: {
    readonly port: typeof port2;
    requestClass?: string;
    readonly attachment?: { value: unknown };
    readonly failure: unknown;
    readonly failureSource: AdmissionFailureSource | undefined;
    readonly cleanupFailures: readonly unknown[];
    service(): void;
    bindDatabaseAuthority(authority: DatabaseAuthority): void;
    abortConstruction(): void;
    finish(outcome?: "not-entered"): void | Promise<void>;
  } = {
    port: port2,
    bindDatabaseAuthority(authority) {
      if (closed || databaseAuthority) {
        throw new SqliteWorkerError(
          "SQLite database authority is already bound or closed",
          "closed",
        );
      }
      databaseAuthority = { ...authority };
    },
    abortConstruction() {
      const completion = admission.finish();
      if (completion !== undefined) {
        throw new SqliteWorkerError(
          "SQLite unstarted admission cleanup did not finish synchronously",
          "closed",
        );
      }
    },
    attachment: attachment === undefined ? undefined : { value: attachment },
    get failure() {
      return failure?.error;
    },
    get failureSource() {
      return failure?.source;
    },
    get cleanupFailures() {
      return cleanupFailures;
    },
    service,
    finish(outcome?: "not-entered") {
      if (finishing) {
        return finishing;
      }
      closed = true;
      // Receipts remain observable; late requests can no longer obtain authority.
      service();
      const acceptedCreations = [...decisions.values()].filter(
        (pending): pending is Promise<void> => pending !== undefined,
      );
      for (const decision of decisions.keys()) {
        if (Atomics.load(decision, 0) === REQUESTED) {
          refuse(
            decision,
            new SqliteWorkerError("SQLite worker admission is closed", "closed"),
            "authority",
          );
        }
      }
      port1.close();
      port2.close();
      const release = () => {
        receipts.finish(outcome);
        observeRequest = undefined;
        if (databaseAuthority?.lease) {
          try {
            databaseAuthority.lease.release();
            databaseAuthority.lease = undefined;
          } catch (error) {
            cleanupFailures.push(error);
          }
        }
        if (!databaseAuthority?.lease) {
          databaseAuthority = undefined;
        }
        // Recovery retains receipts, not the finished request's callbacks or async context.
        callbacks = undefined;
        databaseReplies.release(admission);
      };
      if (acceptedCreations.length === 0) {
        release();
        return undefined;
      }
      finishing = Promise.allSettled(acceptedCreations)
        .then(release)
        .finally(() => {
          finishing = undefined;
        });
      return finishing;
    },
  };
  return admission;
}
