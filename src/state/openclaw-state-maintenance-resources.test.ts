import { afterEach, assert, expect, it } from "vitest";
import { beginDoctorMaintenance } from "../commands/doctor-maintenance.js";
import { acquireGatewayLock } from "../infra/gateway-lock.js";
import {
  listPluginStateInWorker,
  lookupPluginStateInWorker,
  registerPluginStateInWorker,
} from "../plugin-state/plugin-state-worker-client.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { registerOpenClawAgentDatabaseAsyncResource } from "./openclaw-agent-db-resources.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "./openclaw-agent-db.js";
import { retainOpenClawStateDatabase } from "./openclaw-state-db-cache.js";
import { closeOpenClawStateDatabaseAsync, openOpenClawStateDatabase } from "./openclaw-state-db.js";

afterEach(async () => {
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
});

type Maintenance = Awaited<ReturnType<typeof beginMaintenance>>;

function withResources(
  run: (fixture: {
    env: NodeJS.ProcessEnv;
    agent: (agentId: string) => ReturnType<typeof openOpenClawAgentDatabase>;
    begin: (producer: MaintenanceProducer) => Promise<Maintenance>;
    defer: (cleanup: () => Promise<void>) => void;
  }) => Promise<void>,
  scenario?: "external-service",
) {
  return withOpenClawTestState({ label: "maintenance-resources", scenario }, async ({ env }) => {
    await using cleanup = new AsyncDisposableStack();
    await run({
      env,
      agent: (agentId) => openOpenClawAgentDatabase({ agentId, env }),
      async begin(producer) {
        const owner = await beginMaintenance(producer, env);
        cleanup.defer(() => owner.release());
        return owner;
      },
      defer: (close) => cleanup.defer(close),
    });
  });
}

function withExternalResources(run: Parameters<typeof withResources>[0]) {
  return withResources(run, "external-service");
}

// Plugin state keeps cause text out of its public message; the maintenance refusal is the cause.
async function expectMissingMaintenanceScope(operation: Promise<unknown>) {
  const error = await operation.then(() => undefined).catch((caught: unknown) => caught);
  const messages: string[] = [];
  for (let current: unknown = error; current instanceof Error; current = current.cause) {
    messages.push(current.message);
  }
  expect(messages.join("\n")).toContain("without an active schema lease or maintenance scope");
}

function createSharedWorkerClient(env: NodeJS.ProcessEnv) {
  const namespace = { env, pluginId: "maintenance-resources-fixture", namespace: "shared" };
  return {
    register(key: string, value: { value: string }) {
      return registerPluginStateInWorker({
        ...namespace,
        key,
        valueJson: JSON.stringify(value),
        maxEntries: 10,
        overflowPolicy: "reject-new",
      });
    },
    lookup: (key: string) => lookupPluginStateInWorker({ ...namespace, key }),
    entries: () => listPluginStateInWorker(namespace),
  };
}

it.each(["siblings", "nested"] as const)(
  "retains %s agent handles until their common Doctor owner releases",
  (topology) =>
    withExternalResources(async ({ agent, begin }) => {
      const parent = await begin("Doctor");
      const owned = await parent.run(async () => {
        const database = topology === "nested" ? agent("owned") : undefined;
        const first = await begin(topology === "siblings" ? "Doctor" : "Gateway lock");
        const second = topology === "siblings" ? await begin("Doctor") : first;
        const handle = database ?? first.run(() => agent("owned"));
        expect(second.run(() => agent("owned"))).toBe(handle);
        await first.release();
        await second.release();
        expect(handle.db.isOpen).toBe(true);
        return handle;
      });
      await parent.release();
      expect(owned.db.isOpen).toBe(false);
    }),
);

it("settles its agent resource before closing the associated native handle", () =>
  withResources(async ({ agent, begin }) => {
    const earlier = agent("earlier");
    const lock = await begin("Gateway lock");
    const observed: boolean[] = [];
    const owned = lock.run(() => {
      const database = agent("owned");
      const unregister = registerOpenClawAgentDatabaseAsyncResource({
        agentId: database.agentId,
        path: database.path,
        revoke() {},
        async close() {
          await Promise.resolve();
          observed.push(database.db.isOpen);
          unregister();
        },
      });
      return database;
    });
    await lock.release();
    expect({ observed, isOpen: owned.db.isOpen }).toEqual({ observed: [true], isOpen: false });
    const later = agent("later");
    expect([owned, earlier, later].map(({ db }) => db.isOpen)).toEqual([false, true, true]);
  }));

it.each(["new", "existing", "borrowed"] as const)(
  "preserves an independent shared client across maintenance release (%s)",
  (mode) =>
    withResources(async ({ env, begin, defer }) => {
      const store = createSharedWorkerClient(env);
      const earlier = mode === "borrowed" ? "foreign" : "earlier";
      if (mode !== "new") {
        await store.register(earlier, { value: earlier });
      }
      const lock = await begin("Gateway lock");
      const borrowed = await lock.run(async () => {
        const database = mode === "borrowed" ? openOpenClawStateDatabase({ env }) : undefined;
        const reference = database && retainOpenClawStateDatabase(database);
        defer(async () => reference?.release());
        await store.register("owned", { value: "owned" });
        return database && reference ? { database, reference } : undefined;
      });
      await expectMissingMaintenanceScope(store.register("later", { value: "later" }));
      if (borrowed) {
        borrowed.reference.release();
        expect(borrowed.database.db.isOpen).toBe(false);
      }
      await lock.release();
      if (borrowed) {
        expect(borrowed.database.db.isOpen).toBe(false);
        await expect(store.lookup("foreign")).resolves.toEqual({ value: "foreign" });
      }
      await store.register("later", { value: "later" });
      await store.register("after", { value: "after" });
      await expect(store.lookup("after")).resolves.toEqual({ value: "after" });
      expect((await store.entries()).map((entry) => entry.key).toSorted()).toEqual(
        [...(mode === "new" ? [] : [earlier]), "after", "later", "owned"].toSorted(),
      );
    }),
);

type MaintenanceProducer = "Doctor" | "Gateway lock";

async function beginMaintenance(producer: MaintenanceProducer, env: NodeJS.ProcessEnv) {
  const maintenance =
    producer === "Doctor"
      ? await beginDoctorMaintenance({
          options: { repair: true },
          root: null,
          runtime: { log() {}, error() {}, exit() {} },
        })
      : await acquireGatewayLock({ env, role: "sqlite-maintenance", allowInTests: true });
  assert(maintenance, "Expected maintenance owner");
  return maintenance;
}
