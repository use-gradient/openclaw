import { beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCodes } from "../../../packages/gateway-protocol/src/index.js";
import { setCanonicalUserPreferences } from "../../state/user-preferences.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { pushHandlers } from "./push.js";
import { pushSubscription } from "./push.test-support.js";

const mocks = vi.hoisted(() => ({
  getRuntimeConfig: vi.fn(() => ({})),
  resolveProfileId: vi.fn<(profileId: string) => string | undefined>((profileId) => profileId),
  findBoundWebPushSubscriptionByEndpoint:
    vi.fn<(params: { endpoint: string }) => Promise<BoundWebPushSubscription | null>>(),
}));
const findBoundWebPushSubscriptionByEndpoint = mocks.findBoundWebPushSubscriptionByEndpoint;

vi.mock("../../config/config.js", () => ({
  getRuntimeConfig: mocks.getRuntimeConfig,
}));

// mock-isolation: Supply synthetic APNs registration and delivery outcomes without network calls.
vi.mock("../../infra/push-apns.js", async () =>
  (await import("./push.test-support.js")).mockPushApns(),
);

// mock-isolation: Use controlled subscription storage and delivery receipts for handler tests.
vi.mock("../../infra/push-web.js", async () => ({
  ...(await import("./push.test-support.js")).mockPushWeb(),
  withBoundWebPushSubscriptionByEndpoint: async <T>(
    params: { endpoint: string },
    prepare: (
      subscription: BoundWebPushSubscription | null,
    ) => { start: () => T } | undefined | Promise<{ start: () => T } | undefined>,
  ) => (await prepare(await mocks.findBoundWebPushSubscriptionByEndpoint(params)))?.start(),
}));

vi.mock("../../state/user-preferences.js", () => ({
  getCanonicalUserPreferences: vi.fn(async () => ({ profileId: "profile-owner", entries: {} })),
  setCanonicalUserPreferences: vi.fn(async () => ({
    ok: true,
    value: { profileId: "profile-owner" },
  })),
}));

// mock-isolation: Bind synthetic push profiles without opening profile storage.
vi.mock("../../state/user-channel-identity-operations.js", () => ({
  prepareUserProfileSelectionAuthority: vi.fn(async (id: string) => {
    const profileId = mocks.resolveProfileId(id);
    return profileId
      ? { profileId, isCurrent: () => mocks.resolveProfileId(id) === profileId }
      : undefined;
  }),
}));
// mock-isolation: Resolve synthetic push recipients without opening a shared-state worker.
vi.mock("../../state/user-profile-list.js", () => ({
  prepareUserProfileCatalog: async () => ({
    readCurrentIdentity: (id: string) => ({ profileId: mocks.resolveProfileId(id) }),
    release: vi.fn(),
  }),
}));

import {
  broadcastWebPush,
  clearBoundWebPushSubscription,
  registerWebPushSubscription,
  setWebPushSubscriptionPreferences,
  type BoundWebPushSubscription,
} from "../../infra/push-web.js";

type WebPushResults = Awaited<ReturnType<typeof broadcastWebPush>>;

type RespondCall = [boolean, unknown?, { code: string; message: string; details?: unknown }?];
const endpoint = "https://push.example.test/subscription";
const keys = { p256dh: "p256dh", auth: "auth" };
type PushOptions = Parameters<(typeof pushHandlers)["push.web.test"]>[0];

async function request(
  method: keyof typeof pushHandlers,
  params: Record<string, unknown>,
  context: Partial<PushOptions["context"]>,
  client: PushOptions["client"] = null,
) {
  const respond = vi.fn();
  await pushHandlers[method]({
    params,
    respond,
    context: createDirectChatContext(context),
    client,
    req: { type: "req", id: "req-1", method },
    isWebchatConnect: () => false,
  });
  return respond;
}

function webClient(options: { deviceId?: string; userProfileId?: string }) {
  return {
    connect: {
      role: "operator",
      scopes: ["operator.read", "operator.write"],
      device: options.deviceId === undefined ? undefined : { id: options.deviceId },
    },
    ...(options.userProfileId
      ? { authenticatedUserProfile: { profileId: options.userProfileId } }
      : {}),
  } as never;
}

function subscribe(
  options: {
    deviceId?: string;
    userProfileId?: string;
    config?: Record<string, unknown>;
  } = {},
) {
  return request(
    "push.web.subscribe",
    { endpoint, keys },
    { getRuntimeConfig: () => options.config ?? {} },
    webClient({ ...options, deviceId: options.deviceId || undefined }),
  );
}

function boundRequest(
  method: "push.web.preferences.get" | "push.web.preferences.set" | "push.web.unsubscribe",
  params: Record<string, unknown> = {},
  options: { deviceId?: string; userProfileId?: string } = {},
) {
  return request(
    method,
    { endpoint, ...params },
    { broadcastToConnIds: vi.fn() },
    webClient({ ...options, deviceId: options.deviceId ?? "browser-device" }),
  );
}

function expectErrorResponse(respond: ReturnType<typeof vi.fn>, expectedMessagePart?: string) {
  expect(firstRespondCall(respond)).toMatchObject([
    false,
    undefined,
    expectedMessagePart
      ? { code: ErrorCodes.INVALID_REQUEST, message: expect.stringContaining(expectedMessagePart) }
      : { code: ErrorCodes.FORBIDDEN },
  ]);
}

function firstRespondCall(respond: ReturnType<typeof vi.fn>): RespondCall | undefined {
  return respond.mock.calls[0] as RespondCall | undefined;
}

function expectSuccess(respond: ReturnType<typeof vi.fn>, result: unknown) {
  expect(firstRespondCall(respond)).toEqual([true, result, undefined]);
}

function boundSubscription(userProfileId: string | null = null): BoundWebPushSubscription {
  return {
    ...pushSubscription(endpoint, keys, "subscription-1"),
    deviceId: "browser-device",
    userProfileId,
    devicePreferences: { enabled: true, label: "" },
  };
}

describe("push.web.test handler", () => {
  beforeEach(() => {
    vi.mocked(broadcastWebPush).mockReset();
  });

  it.each([false, true])("returns delivery results with success=%s", async (success) => {
    const results: WebPushResults = [
      success
        ? { ok: true, subscriptionId: "active-subscription", statusCode: 201 }
        : {
            ok: false,
            subscriptionId: "rejected-subscription",
            statusCode: 503,
            error: "Service Unavailable",
          },
      { ok: false, subscriptionId: "expired-subscription", statusCode: 410, error: "Gone" },
    ];
    vi.mocked(broadcastWebPush).mockResolvedValue(results);
    const respond = await request("push.web.test", {}, {});
    expect(respond).toHaveBeenCalledTimes(1);
    expect(firstRespondCall(respond)).toEqual(
      success
        ? [true, { results }, undefined]
        : [
            false,
            undefined,
            expect.objectContaining({ code: ErrorCodes.UNAVAILABLE, details: { results } }),
          ],
    );
  });

  it("returns invalid request when no subscriptions are registered", async () => {
    vi.mocked(broadcastWebPush).mockResolvedValue([]);

    const respond = await request("push.web.test", {}, {});
    expectErrorResponse(respond, "no web push subscriptions registered");
  });
});

describe("push.web.subscribe handler", () => {
  beforeEach(() => {
    vi.mocked(registerWebPushSubscription)
      .mockReset()
      .mockResolvedValue(pushSubscription(endpoint, keys, "subscription-1"));
  });

  it("binds the subscription to the authenticated browser device and profile", async () => {
    const respond = await subscribe({
      deviceId: "browser-device",
      userProfileId: "profile-1",
    });

    expect(registerWebPushSubscription).toHaveBeenCalledWith({
      endpoint,
      keys: { p256dh: "p256dh", auth: "auth" },
      binding: { deviceId: "browser-device", userProfileId: "profile-1" },
      guard: expect.objectContaining({ assertCurrent: expect.any(Function) }),
    });
    expectSuccess(respond, { subscriptionId: "subscription-1" });
  });

  it.each([
    { options: {}, error: "paired browser device identity required" },
    {
      options: {
        deviceId: "browser-device",
        config: {
          gateway: {
            roles: {
              default: "guest",
              definitions: {
                guest: { sessions: { others: "none" as const }, agents: [], scopes: [] },
              },
            },
          },
        },
      },
      error: "authenticated user profile",
    },
  ])("rejects subscriptions missing $error", async ({ options, error }) => {
    const respond = await subscribe(options);
    expectErrorResponse(respond, error);
    expect(registerWebPushSubscription).not.toHaveBeenCalled();
  });
});

describe("bound Web Push handlers", () => {
  beforeEach(() => {
    vi.mocked(setCanonicalUserPreferences).mockClear();
    mocks.resolveProfileId.mockImplementation((profileId) => profileId);
    vi.mocked(clearBoundWebPushSubscription).mockReset().mockResolvedValue(true);
    vi.mocked(findBoundWebPushSubscriptionByEndpoint)
      .mockReset()
      .mockResolvedValue(boundSubscription());
    vi.mocked(setWebPushSubscriptionPreferences).mockReset().mockResolvedValue(true);
  });

  it.each([
    "push.web.preferences.get",
    "push.web.preferences.set",
    "push.web.unsubscribe",
  ] as const)(
    "%s rejects a deleted profile instead of treating it as profileless",
    async (method) => {
      vi.mocked(findBoundWebPushSubscriptionByEndpoint).mockResolvedValue(
        boundSubscription("deleted-profile"),
      );
      mocks.resolveProfileId.mockReturnValue(undefined);
      const respond = await boundRequest(
        method,
        method === "push.web.preferences.set"
          ? { scope: "device", preferences: { enabled: true, label: "" } }
          : {},
      );
      expectErrorResponse(respond);
    },
  );

  it.each([{ deviceId: "other-device" }, { deviceId: "" }, { userProfileId: "other-profile" }])(
    "rejects unsubscribe from a different owner: %j",
    async (options) => {
      const respond = await boundRequest("push.web.unsubscribe", {}, options);

      expectErrorResponse(respond);
      expect(clearBoundWebPushSubscription).not.toHaveBeenCalled();
    },
  );

  it("updates device preferences only while the subscription binding matches", async () => {
    const preferences = { enabled: false, label: "phone", categories: { humanMentioned: true } };
    const respond = await boundRequest("push.web.preferences.set", {
      scope: "device",
      preferences,
    });

    expect(setWebPushSubscriptionPreferences).toHaveBeenCalledWith({
      endpoint,
      preferences,
      expectedDeviceId: "browser-device",
      expectedUserProfileId: null,
      guard: expect.objectContaining({ assertCurrent: expect.any(Function) }),
    });
    expectSuccess(respond, { scope: "device", preferences });
  });

  it.each([undefined, true])(
    "saves human mention preference %s, defaulting older client payloads to off",
    async (humanMentioned) => {
      vi.mocked(findBoundWebPushSubscriptionByEndpoint).mockResolvedValue(
        boundSubscription("profile-owner"),
      );
      const preferences = {
        categories: {
          approvalRequested: true,
          agentFinished: false,
          agentQuestion: false,
          scheduledTaskFailed: false,
          ...(humanMentioned === undefined ? {} : { humanMentioned }),
        },
        detailLevel: "private",
        quietHours: { enabled: false, startMinute: 1320, endMinute: 420, timeZone: "UTC" },
        agentIds: [],
      };
      const respond = await boundRequest(
        "push.web.preferences.set",
        {
          scope: "user",
          preferences,
        },
        { userProfileId: "profile-owner" },
      );

      const normalized = {
        ...preferences,
        categories: { ...preferences.categories, humanMentioned: humanMentioned ?? false },
      };
      expect(setCanonicalUserPreferences).toHaveBeenCalledWith(
        "profile-owner",
        { "notifications.web.v1": normalized },
        { assertCurrent: expect.any(Function) },
      );
      expectSuccess(respond, { scope: "user", preferences: normalized });
    },
  );

  it("fails closed when the subscription binding changes during the update", async () => {
    vi.mocked(setWebPushSubscriptionPreferences).mockResolvedValue(false);
    const respond = await boundRequest("push.web.preferences.set", {
      scope: "device",
      preferences: { enabled: true, label: "" },
    });

    expectErrorResponse(respond);
  });

  it("rejects an invalid quiet-hours time zone", async () => {
    const respond = await boundRequest("push.web.preferences.set", {
      scope: "device",
      preferences: {
        enabled: true,
        label: "phone",
        quietHours: {
          enabled: true,
          startMinute: 1320,
          endMinute: 420,
          timeZone: "Not/A_Time_Zone",
        },
      },
    });

    expect(firstRespondCall(respond)).toMatchObject([
      false,
      undefined,
      { code: ErrorCodes.INVALID_REQUEST, message: "invalid notification quiet-hours time zone" },
    ]);
  });
});
