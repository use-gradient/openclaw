import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PresenceEntrySchema } from "../../../packages/gateway-protocol/src/schema/snapshot.js";
import {
  listSystemPresence,
  updateSystemPresence,
  upsertPresence,
} from "../../infra/system-presence.js";
import { buildAuthenticatedPresenceUser } from "../authenticated-presence-user.js";
import { createSessionViewerPresenceDeclarations } from "../session-viewer-presence.js";
import { dispatchProfile, gatewayConnect } from "./client-fixtures.test-support.js";
import {
  recordClientPresenceActivity,
  refreshClientPresence,
  snapshotClientPresence,
} from "./client-presence.js";
import { GatewayClientRegistry } from "./client-registry.js";
import { attachGatewayWsConnectionHandler } from "./ws-connection.js";
import {
  attachGatewayWsForTest,
  createGatewayWsTestRequestContext,
} from "./ws-connection.test-helpers.js";
import type { GatewayWsMessageHandlerParams } from "./ws-connection/message-handler.js";
import { invalidateGatewayPolicyClient, registerGatewayPolicyResponse } from "./ws-policy-close.js";
import type { GatewayWsClient } from "./ws-types.js";

const { attachMessageHandler } = vi.hoisted(() => ({
  attachMessageHandler: vi.fn<(params: GatewayWsMessageHandlerParams) => void>(),
}));
vi.mock("./ws-connection/message-handler.js", () => ({
  attachGatewayWsMessageHandler: attachMessageHandler,
}));

describe("live person presence timing", () => {
  it("qualifies presence sender provenance only from an authenticated profile", () => {
    const validUser = (user: unknown) => Value.Check(PresenceEntrySchema, { ts: 1, user });
    const authenticatedUserId = "same-id";
    const fallback = buildAuthenticatedPresenceUser({ authenticatedUserId });
    expect(fallback).toEqual({ id: authenticatedUserId });
    expect(buildAuthenticatedPresenceUser({})).toBeUndefined();
    const profile = buildAuthenticatedPresenceUser({
      authenticatedUserId,
      authenticatedUserProfile: dispatchProfile(authenticatedUserId, { displayName: "Person" }),
    });
    expect(profile).toMatchObject({
      id: authenticatedUserId,
      identity: { type: "profile", id: authenticatedUserId },
    });
    expect(validUser(profile)).toBe(true);
    expect(
      validUser({
        id: authenticatedUserId,
        identity: {
          type: "observation",
          id: authenticatedUserId,
          pluginId: null,
          accountId: null,
          senderKind: "unknown",
        },
      }),
    ).toBe(false);
  });

  const clients = new GatewayClientRegistry();
  const sockets: ReturnType<typeof attachGatewayWsForTest>["socket"][] = [];
  let nextTestTime = new Date("2040-01-01T00:00:00Z").getTime();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(nextTestTime);
    nextTestTime += 24 * 60 * 60 * 1000;
    attachMessageHandler.mockClear();
  });
  afterEach(() => {
    for (const socket of sockets.splice(0)) {
      close(socket);
    }
    clients.clear();
    vi.setSystemTime(Date.now() + 300_001);
    listSystemPresence();
    vi.useRealTimers();
  });

  async function connect(
    email: string | undefined,
    profileId = "timing-person",
    options: {
      raw?: boolean;
      scope?: string;
      nativeClient?: "openclaw-tui" | "openclaw-macos";
      deferAdmission?: boolean;
    } = {},
  ) {
    const { socket } = attachGatewayWsForTest({
      attach: attachGatewayWsConnectionHandler,
      clients,
      options: {
        buildRequestContext: () =>
          createGatewayWsTestRequestContext({
            nodeRegistry: { get: vi.fn(() => undefined), unregister: vi.fn(() => null) } as never,
          }) as never,
      },
    });
    sockets.push(socket);
    await vi.dynamicImportSettled();
    const handler = attachMessageHandler.mock.lastCall?.[0];
    if (!handler) {
      throw new Error("message handler was not attached");
    }
    const client: GatewayWsClient = {
      socket: socket as unknown as GatewayWsClient["socket"],
      connId: handler.connId,
      presenceKey: handler.connId,
      usesSharedGatewayAuth: false,
      connect: gatewayConnect(options.scope ? [options.scope] : undefined, {
        id: options.nativeClient ?? "openclaw-control-ui",
        mode: options.nativeClient ? "ui" : "webchat",
      }),
      internal: options.scope ? { authenticatedControlUi: true } : undefined,
      authenticatedUserId: email,
      authenticatedUserProfile: options.raw
        ? undefined
        : dispatchProfile(profileId, { displayName: "Timing Person" }),
    };
    if (!options.deferAdmission) {
      expect(handler.setClient(client)).toBe(true);
    }
    return { client, handler, socket, email };
  }

  function personTimes(entry: ReturnType<typeof listSystemPresence>[number] | undefined) {
    return [entry?.onlineSince, entry?.lastActivityAt];
  }

  type Connection = Awaited<ReturnType<typeof connect>>;

  function close(socket: (typeof sockets)[number]) {
    socket.readyState = 3;
    socket.emit("close", 1000, Buffer.alloc(0));
  }

  function setClient(connection: Connection) {
    return connection.handler.setClient(connection.client);
  }

  function activity(connection: Connection, at = Date.now()) {
    vi.setSystemTime(at);
    return recordClientPresenceActivity(clients, connection.client);
  }

  function row(connection: Connection) {
    return listSystemPresence().find((entry) => entry.connectionId === connection.client.connId);
  }
  function expectRow(connection: Connection, expected: object) {
    expect(row(connection)).toMatchObject(expected);
  }

  it("restores connection metadata and viewer declarations after presence cache eviction", async () => {
    const first = await connect("heartbeat@timing.test", "heartbeat-person", {
      nativeClient: "openclaw-tui",
      deferAdmission: true,
    });
    const t = Date.now();
    Object.assign(first.client.connect.client, {
      displayName: "Presence laptop",
      version: "2026.11.1",
      platform: "linux",
      deviceFamily: "Laptop",
      modelIdentifier: "test-laptop",
      timeZone: "Asia/Calcutta",
      instanceId: first.client.presenceKey,
    });
    first.client.connect.device = {
      id: "presence-device",
      publicKey: "test-public-key",
      signature: "test-signature",
      signedAt: t,
      nonce: "test-nonce",
    };
    first.client.connect.scopes = ["operator.read"];
    first.client.clientIp = "203.0.113.10";
    expect(setClient(first)).toBe(true);
    const metadata = {
      host: "Presence laptop",
      clientId: "openclaw-tui",
      version: "2026.11.1",
      platform: "linux",
      deviceFamily: "Laptop",
      modelIdentifier: "test-laptop",
      timeZone: "Asia/Calcutta",
      instanceId: first.client.presenceKey,
      deviceId: "presence-device",
      ip: "203.0.113.10",
      mode: "ui",
      roles: ["operator"],
      scopes: ["operator.read"],
    };
    // Seed the accepted metadata normally published by the connect handshake.
    upsertPresence(first.client.presenceKey!, metadata);
    const declarations = createSessionViewerPresenceDeclarations({
      clients,
      publishPresence: vi.fn(),
    });
    declarations.replace(first.client.connId, ["agent:main:watched"]);
    activity(first);
    vi.setSystemTime(t + 10_000);
    first.socket.emit("pong");
    updateSystemPresence({
      instanceId: first.client.presenceKey,
      text: "heartbeat",
      lastInputSeconds: 0,
    });
    expectRow(first, {
      ts: t + 10_000,
      onlineSince: t,
      lastActivityAt: t,
      connectionLastActivityAt: t,
      ...metadata,
      watchedSessions: ["agent:main:watched"],
    });

    vi.setSystemTime(t + 20_000);
    for (let index = 0; index < 201; index++) {
      upsertPresence(`timing-eviction-${index}`, { text: "cache pressure" });
    }
    expect(row(first)).toBeUndefined();
    expect(snapshotClientPresence(clients)).toMatchObject([
      {
        connectionId: first.client.connId,
        user: { id: "heartbeat-person" },
        connectionLastActivityAt: t,
        timeZone: "Asia/Calcutta",
        ip: "203.0.113.10",
      },
    ]);
    const overlap = await connect("eviction@timing.test", "heartbeat-person", {
      nativeClient: "openclaw-macos",
    });
    expectRow(first, {
      ...metadata,
      connectionLastActivityAt: t,
      watchedSessions: ["agent:main:watched"],
    });
    expect(personTimes(row(overlap))).toEqual([t, t]);

    vi.setSystemTime(t + 400_000);
    expect(row(overlap)).toBeUndefined();
    expect(activity(overlap)).toBe(true);
    expectRow(first, { ...metadata, watchedSessions: ["agent:main:watched"] });
    expectRow(overlap, {
      onlineSince: t,
      lastActivityAt: t + 400_000,
      connectionLastActivityAt: t + 400_000,
    });
  });

  it("keeps delayed identity timing on its accepted socket without reviving closed clients", async () => {
    const delayed = await connect("pending@timing.test", "delayed-person", {
      deferAdmission: true,
    });
    const profile = delayed.client.authenticatedUserProfile;
    delete delayed.client.authenticatedUserProfile;
    delayed.client.authenticatedGitHubIdentitySync = async () => ({
      profileId: "delayed-person",
      updatedAt: 1,
    });
    const t = Date.now();
    setClient(delayed);
    expect(row(delayed)).toBeUndefined();
    expect(activity(delayed)).toBe(false);
    vi.setSystemTime(t + 1_000);
    delayed.client.authenticatedUserProfile = profile;
    refreshClientPresence(clients, delayed.client);
    expectRow(delayed, { onlineSince: t });
    close(delayed.socket);
    vi.setSystemTime(t + 400_000);
    expect(refreshClientPresence(clients, delayed.client)).toBe(false);
    expect(activity(delayed)).toBe(false);
    expect(row(delayed)).toBeUndefined();
  });

  it.each([
    { role: "operator", local: true, instanceId: "reported-instance", ip: undefined },
    { role: "node", local: false, instanceId: "paired-device", ip: "203.0.113.20" },
  ])("preserves $role device identity and local IP policy in snapshots", async (expected) => {
    const connection = await connect("device@timing.test", "device-person", {
      deferAdmission: true,
    });
    connection.client.connect.role = expected.role;
    connection.client.connect.client.instanceId = "reported-instance";
    connection.client.connect.device = {
      id: "paired-device",
      publicKey: "test-public-key",
      signature: "test-signature",
      signedAt: Date.now(),
      nonce: "test-nonce",
    };
    connection.client.clientIp = "203.0.113.20";
    connection.client.internal = expected.local ? { isLocalClient: true } : undefined;
    expect(setClient(connection)).toBe(true);
    expect(snapshotClientPresence(clients)).toMatchObject([
      { deviceId: "paired-device", instanceId: expected.instanceId, ip: expected.ip },
    ]);
  });

  it("rejects copied, invalidated, closing, and unregistered clients without changing activity", async () => {
    const live = await connect("exact@timing.test", "exact-person");
    expect(recordClientPresenceActivity(clients, { ...live.client })).toBe(false);
    live.client.invalidated = true;
    expect(activity(live)).toBe(false);
    expect(snapshotClientPresence(clients)).toEqual([]);
    live.client.invalidated = false;
    live.socket.readyState = 2;
    expect(activity(live)).toBe(false);
    expect(snapshotClientPresence(clients)).toEqual([]);
    expect(row(live)?.lastActivityAt).toBeUndefined();
    const rejected = await connect("rejected@timing.test", undefined, { deferAdmission: true });
    rejected.socket.emit("close", 1000, Buffer.alloc(0));
    expect(setClient(rejected)).toBe(false);
    expect(rejected.client.personPresence).toBeUndefined();
    expect(row(rejected)).toBeUndefined();
  });

  it.each(["ephemeral", "unidentified", "node"])(
    "does not create person timing for %s clients",
    async (kind) => {
      const connection = await connect(`${kind}@timing.test`, undefined, { deferAdmission: true });
      if (kind === "ephemeral") {
        delete connection.client.presenceKey;
      } else if (kind === "node") {
        connection.client.connect.role = "node";
      } else {
        delete connection.client.authenticatedUserId;
        delete connection.client.authenticatedUserProfile;
      }
      expect(setClient(connection)).toBe(true);
      expect(connection.client.personPresence).toBeUndefined();
      expect(activity(connection)).toBe(false);
    },
  );
});
