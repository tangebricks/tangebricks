// Story 12.6: push for this device with a stubbed browser (service worker container, PushManager, Notification) and a
// stubbed Studio API. Turning on asks permission, registers /sw.js at "/", subscribes with the server's key and sends
// the subscription to the org; a key change renews the subscription; turning off removes the device and, with no org
// left, drops the subscription and the worker; an unsupported browser does nothing and says so. No key is committed:
// the fixture public key is made per run.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  needsHomeScreen,
  pushSupported,
  readPushState,
  refreshPush,
  releasePushOnSignOut,
  removePushDevice,
  thisDeviceId,
  turnOffPush,
  turnOnPush,
} from "../src/notifications/push-subscribe.ts";
import type { PushEnvironment } from "../src/notifications/push-subscribe.ts";

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

async function fixturePublicKey(): Promise<string> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as {
    publicKey: Parameters<typeof crypto.subtle.exportKey>[1];
  };
  return b64url(new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer));
}

class FakeSubscription {
  unsubscribed = false;
  readonly endpoint: string;
  readonly key: Uint8Array;
  constructor(endpoint: string, key: Uint8Array) {
    this.endpoint = endpoint;
    this.key = key;
  }
  toJSON() {
    return { endpoint: this.endpoint, expirationTime: null, keys: { p256dh: "p256dh-key", auth: "auth-secret" } };
  }
  async unsubscribe() {
    this.unsubscribed = true;
    return true;
  }
}

class FakeBrowser {
  permission: NotificationPermission = "default";
  answer: NotificationPermission = "granted";
  permissionAsks = 0;
  registered: Array<{ url: string; options: RegistrationOptions | undefined }> = [];
  registration: { unregistered: boolean; subscription: FakeSubscription | null; subscribes: number; updates: number } | null = null;
  store = new Map<string, string>();
  serial = 0;
  userId: string | null = "user_a";
  clock = 1_000_000_000;

  env(overrides: Partial<PushEnvironment> = {}): PushEnvironment {
    const readPermission = () => this.permission;
    const reg = () => {
      const state = this.registration!;
      return {
        active: {},
        installing: null,
        waiting: null,
        update: async () => {
          state.updates += 1;
        },
        unregister: async () => {
          state.unregistered = true;
          this.registration = null;
          return true;
        },
        pushManager: {
          getSubscription: async () => (state.subscription && !state.subscription.unsubscribed ? state.subscription : null),
          subscribe: async (options: PushSubscriptionOptionsInit) => {
            state.subscribes += 1;
            this.serial += 1;
            state.subscription = new FakeSubscription(
              `https://fcm.googleapis.com/fcm/send/device-${this.serial}`,
              new Uint8Array(options.applicationServerKey as ArrayBuffer),
            );
            return state.subscription;
          },
        },
      } as unknown as ServiceWorkerRegistration;
    };
    return {
      serviceWorker: {
        register: async (url: string | URL, options?: RegistrationOptions) => {
          this.registered.push({ url: String(url), options });
          this.registration ??= { unregistered: false, subscription: null, subscribes: 0, updates: 0 };
          return reg();
        },
        getRegistration: async () => (this.registration ? reg() : undefined),
      } as unknown as PushEnvironment["serviceWorker"],
      notifications: {
        get permission() {
          return readPermission();
        },
        requestPermission: async () => {
          this.permissionAsks += 1;
          this.permission = this.answer;
          return this.permission;
        },
      },
      pushSupported: true,
      storage: {
        getItem: (k: string) => this.store.get(k) ?? null,
        setItem: (k: string, v: string) => void this.store.set(k, v),
        removeItem: (k: string) => void this.store.delete(k),
      },
      userId: this.userId,
      now: () => this.clock,
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
      ...overrides,
    };
  }
}

interface Call {
  method: string;
  path: string;
  body: unknown;
}

let calls: Call[] = [];
let publicKey: { publicKey: string; keyId: string } | null = null;
let deviceSerial = 0;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

beforeEach(async () => {
  calls = [];
  deviceSerial = 0;
  publicKey = { publicKey: await fixturePublicKey(), keyId: "key-one-0000000a" };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (path === "/api/push/public-key") {
      return publicKey ? json(publicKey) : json({ error: { code: "PUSH_NOT_CONFIGURED", message: "off" } }, 503);
    }
    if (method === "POST") {
      deviceSerial += 1;
      return json({ device: { id: `psub_${deviceSerial}`, deviceLabel: "Chrome on Windows" } }, 201);
    }
    if (method === "DELETE") return json({ ok: true });
    return json({ devices: [] });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Story 12.6: push-subscribe", () => {
  it("turning on asks permission, registers /sw.js at /, subscribes with the server's key and sends the subscription", async () => {
    const browser = new FakeBrowser();
    const env = browser.env();
    const device = await turnOnPush("org_a", env);
    expect(browser.permissionAsks).toBe(1);
    expect(browser.registered).toEqual([{ url: "/sw.js", options: { scope: "/", updateViaCache: "none" } }]);
    expect(b64url(browser.registration!.subscription!.key)).toBe(publicKey!.publicKey);
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.path).toBe("/api/orgs/org_a/push/subscriptions");
    expect(post.body).toEqual({
      endpoint: "https://fcm.googleapis.com/fcm/send/device-1",
      keys: { p256dh: "p256dh-key", auth: "auth-secret" },
      expirationTime: null,
      deviceLabel: "Chrome on Windows",
    });
    expect(device.id).toBe("psub_1");
    expect(thisDeviceId("org_a", env)).toBe("psub_1");
    expect(await readPushState("org_a", env)).toEqual({ kind: "on", deviceId: "psub_1" });
  });

  it("asks nothing when permission is already granted, and registers nothing when it is refused", async () => {
    const granted = new FakeBrowser();
    granted.permission = "granted";
    await turnOnPush("org_a", granted.env());
    expect(granted.permissionAsks).toBe(0);

    const refused = new FakeBrowser();
    refused.answer = "denied";
    await expect(turnOnPush("org_a", refused.env())).rejects.toMatchObject({ code: "PUSH_PERMISSION_BLOCKED" });
    expect(refused.registered).toEqual([]);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect(await readPushState("org_a", refused.env())).toEqual({ kind: "blocked" });
  });

  it("refresh re-sends an unchanged subscription at most once a day per org", async () => {
    const browser = new FakeBrowser();
    const env = browser.env();
    await turnOnPush("org_a", env);
    const first = browser.registration!.subscription!;

    calls = [];
    await refreshPush("org_a", env);
    browser.clock += 23 * 3_600_000;
    await refreshPush("org_a", env);
    expect(calls.filter((c) => c.method === "POST")).toEqual([]);
    expect(browser.registration!.updates).toBe(2);

    browser.clock += 2 * 3_600_000;
    await refreshPush("org_a", env);
    expect(calls.filter((c) => c.method === "POST").map((c) => [c.path, (c.body as { endpoint: string }).endpoint])).toEqual([
      ["/api/orgs/org_a/push/subscriptions", first.endpoint],
    ]);
    expect(browser.registration!.subscribes).toBe(1);
    calls = [];
    await refreshPush("org_a", env);
    expect(calls.filter((c) => c.method === "POST")).toEqual([]);
  });

  it("a key change or a browser-rotated subscription is sent at once, to every org", async () => {
    const browser = new FakeBrowser();
    const env = browser.env();
    await turnOnPush("org_a", env);
    await turnOnPush("org_b", env);
    expect(browser.registration!.subscribes).toBe(1);
    const first = browser.registration!.subscription!;

    // The server's key changed (another tab or device saw it first): renewed with the new key, without asking.
    publicKey = { publicKey: await fixturePublicKey(), keyId: "key-two-0000000b" };
    calls = [];
    await refreshPush("org_b", env);
    expect(first.unsubscribed).toBe(true);
    expect(browser.registration!.subscribes).toBe(2);
    expect(b64url(browser.registration!.subscription!.key)).toBe(publicKey.publicKey);
    expect(browser.permissionAsks).toBe(1);
    const renewed = browser.registration!.subscription!.endpoint;
    expect(
      calls
        .filter((c) => c.method === "POST")
        .map((c) => [c.path, (c.body as { endpoint: string }).endpoint])
        .sort(),
    ).toEqual([
      ["/api/orgs/org_a/push/subscriptions", renewed],
      ["/api/orgs/org_b/push/subscriptions", renewed],
    ]);

    // The browser rotated the subscription (sw.js renewed it on pushsubscriptionchange): sent at once, to every org.
    browser.registration!.subscription = new FakeSubscription("https://fcm.googleapis.com/fcm/send/rotated", new Uint8Array());
    calls = [];
    await refreshPush("org_a", env);
    expect(browser.registration!.subscribes).toBe(2);
    expect(
      calls
        .filter((c) => c.method === "POST")
        .map((c) => [c.path, (c.body as { endpoint: string }).endpoint])
        .sort(),
    ).toEqual([
      ["/api/orgs/org_a/push/subscriptions", "https://fcm.googleapis.com/fcm/send/rotated"],
      ["/api/orgs/org_b/push/subscriptions", "https://fcm.googleapis.com/fcm/send/rotated"],
    ]);

    // Turning on in a third org with the same key reuses the subscription.
    calls = [];
    await turnOnPush("org_c", env);
    expect(browser.registration!.subscribes).toBe(2);
    expect(calls.filter((c) => c.method === "POST").map((c) => c.path)).toEqual(["/api/orgs/org_c/push/subscriptions"]);
  });

  it("another user on this browser never refreshes or reuses the last user's push", async () => {
    const browser = new FakeBrowser();
    await turnOnPush("org_a", browser.env());
    const first = browser.registration!.subscription!;

    browser.userId = "user_b";
    const asB = browser.env();
    publicKey = { publicKey: await fixturePublicKey(), keyId: "key-two-0000000b" };
    calls = [];
    browser.clock += 30 * 86_400_000;
    await refreshPush("org_a", asB);
    expect(calls).toEqual([]);
    expect(browser.registration!.subscribes).toBe(1);
    expect(thisDeviceId("org_a", asB)).toBeNull();
    expect(await readPushState("org_a", asB)).toEqual({ kind: "off" });

    // B turning push on (from the button) makes a new subscription of B's own; A's is dropped.
    await turnOnPush("org_a", asB);
    expect(first.unsubscribed).toBe(true);
    expect(browser.registration!.subscribes).toBe(2);
    expect(JSON.parse(browser.store.get("studio.push.v1")!).userId).toBe("user_b");
  });

  it("sign-out deletes this device's rows, drops the subscription and the worker and clears the record", async () => {
    const browser = new FakeBrowser();
    const env = browser.env();
    await turnOnPush("org_a", env);
    await turnOnPush("org_b", env);
    const subscription = browser.registration!.subscription!;
    calls = [];
    await releasePushOnSignOut(env);
    expect(calls.map((c) => [c.method, c.path, c.body]).sort()).toEqual([
      ["DELETE", "/api/orgs/org_a/push/subscriptions", { endpoint: subscription.endpoint }],
      ["DELETE", "/api/orgs/org_b/push/subscriptions", { endpoint: subscription.endpoint }],
    ]);
    expect(subscription.unsubscribed).toBe(true);
    expect(browser.registration).toBeNull();
    expect(browser.store.size).toBe(0);
  });

  it("sign-out still clears everything here when the server can't be reached", async () => {
    const browser = new FakeBrowser();
    const env = browser.env();
    await turnOnPush("org_a", env);
    const subscription = browser.registration!.subscription!;
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("Failed to fetch");
    });
    await expect(releasePushOnSignOut(env)!).resolves.toBeUndefined();
    expect(subscription.unsubscribed).toBe(true);
    expect(browser.registration).toBeNull();
    expect(browser.store.size).toBe(0);
  });

  it("refresh never asks, registers or sends anything for an org push was not turned on for", async () => {
    const browser = new FakeBrowser();
    browser.permission = "granted";
    await refreshPush("org_a", browser.env());
    expect(browser.registered).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("turning off removes this device by endpoint; with no org left it drops the subscription and the worker", async () => {
    const browser = new FakeBrowser();
    const env = browser.env();
    await turnOnPush("org_a", env);
    await turnOnPush("org_b", env);
    const subscription = browser.registration!.subscription!;

    calls = [];
    await turnOffPush("org_a", env);
    expect(calls).toEqual([{ method: "DELETE", path: "/api/orgs/org_a/push/subscriptions", body: { endpoint: subscription.endpoint } }]);
    expect(subscription.unsubscribed).toBe(false);
    expect(browser.registration).not.toBeNull();
    expect(await readPushState("org_a", env)).toEqual({ kind: "off" });

    // Removing this device from org_b's list is turning push off there: the last org, so everything goes.
    await removePushDevice("org_b", thisDeviceId("org_b", env)!, env);
    expect(subscription.unsubscribed).toBe(true);
    expect(browser.registration).toBeNull();
    expect(browser.store.size).toBe(0);
  });

  it("an unsupported browser and a Studio without push say so and register nothing", async () => {
    const browser = new FakeBrowser();
    const unsupported = browser.env({ pushSupported: false });
    expect(await readPushState("org_a", unsupported)).toEqual({ kind: "unsupported" });
    await expect(turnOnPush("org_a", unsupported)).rejects.toMatchObject({ code: "PUSH_UNSUPPORTED" });
    expect(browser.permissionAsks).toBe(0);
    expect(calls).toEqual([]);

    publicKey = null;
    expect(await readPushState("org_a", browser.env())).toEqual({ kind: "not-configured" });
    browser.permission = "granted";
    await expect(turnOnPush("org_a", browser.env())).rejects.toMatchObject({ code: "PUSH_NOT_CONFIGURED" });
    expect(browser.registered).toEqual([]);
  });
});

describe("Story 12.11: iOS outside a home-screen app", () => {
  const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
  const IPAD_AS_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15";

  it("an iPhone or iPad in a Safari tab needs Studio on the Home Screen; standalone, a Mac and other browsers don't", () => {
    const browser = new FakeBrowser();
    expect(needsHomeScreen(browser.env({ userAgent: IPHONE, standalone: false }))).toBe(true);
    expect(needsHomeScreen(browser.env({ userAgent: IPAD_AS_MAC, standalone: false, maxTouchPoints: 5 }))).toBe(true);
    expect(needsHomeScreen(browser.env({ userAgent: IPHONE, standalone: true }))).toBe(false);
    expect(needsHomeScreen(browser.env({ userAgent: IPAD_AS_MAC, standalone: false, maxTouchPoints: 0 }))).toBe(false);
    expect(needsHomeScreen(browser.env({ standalone: false }))).toBe(false);
    // Unknown (a stub without it) gates nothing.
    expect(needsHomeScreen(browser.env({ userAgent: IPHONE }))).toBe(false);
  });

  it("reads as add-to-home-screen, is not offered, and turning on refuses without asking or registering", async () => {
    const browser = new FakeBrowser();
    const env = browser.env({ userAgent: IPHONE, standalone: false });
    expect(await readPushState("org_a", env)).toEqual({ kind: "add-to-home-screen" });
    expect(pushSupported(env)).toBe(false);
    await expect(turnOnPush("org_a", env)).rejects.toMatchObject({ code: "PUSH_UNSUPPORTED" });
    expect(browser.permissionAsks).toBe(0);
    expect(browser.registered).toEqual([]);
  });
});
