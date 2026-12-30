// Story 12.11 (AD-8, AD-12): turning push on from the phone, at 390px against the e2e backend (story 12.2's API, the
// per-run fixture VAPID public key). As in push-device.spec.ts, notification permission is granted and PushManager's
// subscribe and getSubscription are stubbed to hand out one fixed browser subscription (Chromium's push service is not
// reachable from a test); /sw.js is really registered and the API really stores, lists and deletes the device.
//
// "Notify me on this phone" in the Inbox header opens the control inline: Turn on push lists this device, and Remove
// takes it off the list (and off the server). The account menu's entry opens the same control under the frame header.
// With the control open, axe, the no-overflow check and the route-tree guard pass (the panel's buttons carry the guard's
// `data-phone-action="push"` allowance). On an iPhone user agent without standalone display, the control says to add
// Studio to the Home Screen first and offers no button. Alice's devices are cleared after each test, so the other push
// specs start from none.
import { expect, studioTest } from "./studio-test.ts";
import type { APIRequestContext, Page } from "@playwright/test";
import { expectAxeClean, expectNoEditingSurface, expectNoHorizontalOverflow, PHONE_VIEWPORT, settlePhone } from "./phone-guard.ts";
import { e2eProjectToken } from "./project-token.ts";

const test = studioTest();

const PROJECT = `phone-push-${Date.now().toString(36)}`;
const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";

async function browserSubscription() {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const p256dh = Buffer.from(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))).toString("base64url");
  const auth = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url");
  return { endpoint: `https://fcm.googleapis.com/fcm/send/e2e-phone-${crypto.randomUUID()}`, keys: { p256dh, auth } };
}

/** Granted notifications and a stubbed PushManager handing out `sub` (see push-device.spec.ts for why). */
async function stubPush(page: Page) {
  const sub = await browserSubscription();
  await page.addInitScript(() => {
    Object.defineProperty(Notification, "permission", { get: () => "granted", configurable: true });
  });
  await page.addInitScript((data) => {
    const KEY = "__e2ePushSubscription";
    const make = (s: typeof data) => ({
      endpoint: s.endpoint,
      expirationTime: null,
      options: { userVisibleOnly: true },
      toJSON: () => ({ endpoint: s.endpoint, expirationTime: null, keys: s.keys }),
      unsubscribe: async () => {
        localStorage.removeItem(KEY);
        return true;
      },
    });
    PushManager.prototype.subscribe = async function () {
      localStorage.setItem(KEY, JSON.stringify(data));
      return make(data) as unknown as PushSubscription;
    };
    PushManager.prototype.getSubscription = async function () {
      const raw = localStorage.getItem(KEY);
      return raw ? (make(JSON.parse(raw) as typeof data) as unknown as PushSubscription) : null;
    };
  }, sub);
}

async function signInAtInbox(page: Page) {
  await page.goto(`/p/${PROJECT}/inbox`);
  await expect(page.getByTestId("auth-screen")).toBeVisible({ timeout: 15_000 });
  await page.getByTestId("auth-email-input").fill("alice@example.com");
  await page.getByTestId("auth-password-input").fill("password12345");
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("phone-frame")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("phone-inbox")).toBeVisible({ timeout: 15_000 });
}

/** Every device Alice (signed in on `request`) has, in every org, as the API lists them. */
async function aliceDevices(request: APIRequestContext) {
  const me = (await (await request.get("/api/auth/me")).json()) as { orgs?: Array<{ id: string }> };
  const all: Array<{ orgId: string; id: string; pushService: string }> = [];
  for (const org of me.orgs ?? []) {
    const res = await request.get(`/api/orgs/${org.id}/push/subscriptions`);
    if (!res.ok()) continue;
    for (const d of ((await res.json()) as { devices: Array<{ id: string; pushService: string }> }).devices) all.push({ orgId: org.id, ...d });
  }
  return all;
}

async function clearDevices(request: APIRequestContext) {
  for (const d of await aliceDevices(request).catch(() => [])) {
    await request.delete(`/api/orgs/${d.orgId}/push/subscriptions/${encodeURIComponent(d.id)}`).catch(() => undefined);
  }
}

async function checkOpen(page: Page, label: string) {
  await settlePhone(page, 5_000);
  await expectNoHorizontalOverflow(page, label);
  await expectNoEditingSurface(page, label);
  await expectAxeClean(page, label);
}

test.describe("Story 12.11: turn on push from the phone", () => {
  test.beforeAll(async () => {
    await e2eProjectToken(PROJECT);
  });

  test("turns push on from the Inbox header, lists this phone, removes it, and opens from the account menu", async ({ page, context, browserName }) => {
    // Story 13.5: Playwright's WebKit has no Notification or PushManager, so the control rightly says "unsupported" there
    // and there is nothing to stub. Push on a real iPhone (a home-screen app) is in the owner's real-device checks.
    test.skip(browserName === "webkit", "Playwright WebKit has no Push API");
    test.setTimeout(150_000);
    await context.grantPermissions(["notifications"]);
    await stubPush(page);
    await page.setViewportSize(PHONE_VIEWPORT);
    await signInAtInbox(page);
    try {
      await clearDevices(page.request);
      // Nothing is registered or asked on load.
      expect(await page.evaluate(() => navigator.serviceWorker.getRegistrations().then((r) => r.length))).toBe(0);

      const entry = page.getByTestId("phone-push-entry");
      await expect(entry).toHaveText("Notify me on this phone");
      await expect(entry).toHaveAttribute("aria-expanded", "false");
      await entry.click();
      const panel = page.getByTestId("phone-inbox-push");
      const control = panel.getByTestId("push-control");
      await expect(control).toHaveAttribute("data-state", "off", { timeout: 15_000 });
      await expect(control.getByTestId("push-devices-empty")).toBeVisible();
      await checkOpen(page, "phone Inbox, push control open (off)");

      await control.getByTestId("push-control-toggle").click();
      await expect(control).toHaveAttribute("data-state", "on", { timeout: 15_000 });
      const device = control.getByTestId("push-device");
      await expect(device).toHaveCount(1);
      await expect(device).toContainText("This device");
      expect((await aliceDevices(page.request)).map((d) => d.pushService)).toEqual(["fcm.googleapis.com"]);
      await checkOpen(page, "phone Inbox, push control open (on, one device)");

      // Remove from the device list: gone from the list and from the server.
      await device.getByTestId("push-device-remove").click();
      await expect(control.getByTestId("push-devices-empty")).toBeVisible({ timeout: 15_000 });
      expect(await aliceDevices(page.request)).toEqual([]);

      await panel.getByTestId("phone-push-close").click();
      await expect(panel).toHaveCount(0);

      // The account menu's entry opens the same control under the frame header (not a sheet).
      await page.getByTestId("phone-account-trigger").click();
      await page.getByTestId("phone-account-push").click();
      const framePanel = page.getByTestId("phone-account-push-panel");
      await expect(framePanel.getByTestId("push-control")).toHaveAttribute("data-state", /^(on|off)$/, { timeout: 15_000 });
      await checkOpen(page, "phone frame, push control open from the account menu");
      await framePanel.getByTestId("phone-push-close").click();
      await expect(framePanel).toHaveCount(0);
    } finally {
      await clearDevices(page.request);
    }
  });

  test("on an iPhone outside a home-screen app, it says to add Studio to the Home Screen first", async ({ browser }, testInfo) => {
    test.setTimeout(120_000);
    const { baseURL, extraHTTPHeaders } = testInfo.project.use;
    const context = await browser.newContext({ baseURL, extraHTTPHeaders, userAgent: IPHONE_UA, viewport: PHONE_VIEWPORT, hasTouch: true });
    try {
      await context.grantPermissions(["notifications"]);
      const page = await context.newPage();
      await stubPush(page);
      await signInAtInbox(page);
      // Not a home-screen app: display-mode is "browser".
      expect(await page.evaluate(() => matchMedia("(display-mode: standalone)").matches)).toBe(false);
      await page.getByTestId("phone-push-entry").click();
      const control = page.getByTestId("phone-inbox-push").getByTestId("push-control");
      await expect(control).toHaveAttribute("data-state", "add-to-home-screen", { timeout: 15_000 });
      await expect(control.getByTestId("push-control-state")).toHaveText(/add Studio to your Home Screen first/);
      await expect(control.getByTestId("push-control-toggle")).toHaveCount(0);
      await checkOpen(page, "phone Inbox on an iPhone tab, push control open");
      expect(await page.evaluate(() => navigator.serviceWorker.getRegistrations().then((r) => r.length))).toBe(0);
    } finally {
      await context.close();
    }
  });
});
