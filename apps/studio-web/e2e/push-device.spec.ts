// Story 12.6: push on this device, against the e2e backend (story 12.2's API, a fixture VAPID public key made per run).
//
// Notification permission is granted to the context. Chromium's real push service is not reachable from a test, so
// PushManager.subscribe and getSubscription are stubbed in the page to hand out one fixed browser subscription (a real
// P-256 key and auth secret made here); everything else is real: /sw.js is registered at "/", the subscription is sent
// to the org and listed by the API, and a synthetic push is delivered to the real service worker over the DevTools
// protocol (ServiceWorker.deliverPushMessage). The notification it shows has the payload's title, no body and only the
// deep link (headless Chromium can't display one, so the worker's showNotification call is recorded); opening that link
// lands on the Inbox item. Turning push off removes the device and unregisters the worker.
// The click handler itself (focus an open tab or open the link, never another origin) is proven in test/sw.node.test.ts:
// a test can't click an OS notification. Axe passes on the control. /sw.js answers JavaScript, not index.html.
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { currentProject, newProject } from "./shell-helpers.ts";

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByTestId("auth-email-input").fill("alice@example.com");
  await page.getByTestId("auth-password-input").fill("password12345");
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
}

/** Creates a token in the open Connect an agent sheet and reads it from the copied Claude Code command. */
async function issueToken(page: Page): Promise<string> {
  const sheet = page.getByRole("dialog", { name: "Connect an agent" });
  await sheet.getByTestId("connect-agent-issue").click();
  await expect(sheet.getByTestId("connect-agent-sheet")).toHaveAttribute("data-step", "waiting", { timeout: 15_000 });
  await sheet.getByTestId("connect-agent-copy-claude-code").click();
  const command = await page.evaluate(() => navigator.clipboard.readText());
  return /Bearer ([^"\s]+)"/.exec(command)![1]!;
}

async function browserSubscription() {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const p256dh = Buffer.from(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))).toString("base64url");
  const auth = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url");
  return { endpoint: `https://fcm.googleapis.com/fcm/send/e2e-${crypto.randomUUID()}`, keys: { p256dh, auth } };
}

test.describe("Push on this device (story 12.6)", () => {
  test("/sw.js and the manifest are served as files, not the app page", async ({ request }) => {
    const sw = await request.get("/sw.js");
    expect(sw.status()).toBe(200);
    expect(sw.headers()["content-type"]).toMatch(/javascript/);
    expect(await sw.text()).toContain('addEventListener("push"');
    const manifest = await request.get("/manifest.webmanifest");
    expect(manifest.status()).toBe(200);
    expect(((await manifest.json()) as { display: string }).display).toBe("standalone");
  });

  test("turns push on from the control, gets a push with only the title and link, opens it, and turns push off", async ({ page, context, request }) => {
    test.setTimeout(150_000);
    await context.grantPermissions(["notifications", "clipboard-read", "clipboard-write"]);
    const subscription = await browserSubscription();
    // Headless Chromium reports Notification.permission as "denied" even when the context granted it (the Permissions
    // API says "granted"); the page is told what the browser actually allows.
    await page.addInitScript(() => {
      Object.defineProperty(Notification, "permission", { get: () => "granted", configurable: true });
    });
    await page.addInitScript((sub) => {
      const KEY = "__e2ePushSubscription";
      const make = (data: typeof sub) => ({
        endpoint: data.endpoint,
        expirationTime: null,
        options: { userVisibleOnly: true },
        toJSON: () => ({ endpoint: data.endpoint, expirationTime: null, keys: data.keys }),
        unsubscribe: async () => {
          localStorage.removeItem(KEY);
          return true;
        },
      });
      PushManager.prototype.subscribe = async function () {
        localStorage.setItem(KEY, JSON.stringify(sub));
        return make(sub) as unknown as PushSubscription;
      };
      PushManager.prototype.getSubscription = async function () {
        const raw = localStorage.getItem(KEY);
        return raw ? (make(JSON.parse(raw) as typeof sub) as unknown as PushSubscription) : null;
      };
    }, subscription);

    await signIn(page);
    await newProject(page);
    const project = await currentProject(page);
    // Every device alice has in any of her orgs, as the API lists them.
    const listDevices = async () => {
      const me = (await (await page.request.get("/api/auth/me")).json()) as { orgs: Array<{ id: string }> };
      const all: Array<{ id: string; pushService: string }> = [];
      for (const org of me.orgs) {
        const res = await page.request.get(`/api/orgs/${org.id}/push/subscriptions`);
        expect(res.status()).toBe(200);
        all.push(...((await res.json()) as { devices: Array<{ id: string; pushService: string }> }).devices);
      }
      return all;
    };
    expect(await listDevices()).toEqual([]);

    // Nothing is registered on load.
    expect(await page.evaluate(() => navigator.serviceWorker.getRegistrations().then((r) => r.length))).toBe(0);

    // The Connect an agent sheet: once the agent connects, notifications are allowed here, so push is offered.
    await page.goto(`/p/${project}/agents?connect=1`);
    const sheet = page.getByRole("dialog", { name: "Connect an agent" });
    await expect(sheet).toBeVisible({ timeout: 15_000 });
    const token = await issueToken(page);
    const mcp = await request.post("/mcp", {
      headers: { authorization: `Bearer ${token}` },
      data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_blueprint_summary", arguments: { project } } },
    });
    expect(mcp.status()).toBe(200);
    const control = sheet.getByTestId("push-control");
    await expect(control).toHaveAttribute("data-state", "off", { timeout: 15_000 });
    await expect(control.getByTestId("push-devices-empty")).toBeVisible();

    await control.getByTestId("push-control-toggle").click();
    await expect(control).toHaveAttribute("data-state", "on", { timeout: 15_000 });
    await expect(control.getByTestId("push-control-state")).toContainText("On.");
    const device = control.getByTestId("push-device");
    await expect(device).toHaveCount(1);
    await expect(device).toContainText("This device");
    const devices = await listDevices();
    expect(devices).toHaveLength(1);
    expect(devices[0]!.pushService).toBe("fcm.googleapis.com");

    // Axe on the control.
    await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
    const axe = await new AxeBuilder({ page })
      .include('[data-testid="push-control"]')
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axe.violations.map((v) => `${v.id}: ${JSON.stringify(v.nodes.map((n) => n.target))}`)).toEqual([]);

    // A real Inbox item, so the deep link has something to show.
    const proposed = await request.post("/mcp", {
      headers: { authorization: `Bearer ${token}` },
      data: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "apply_ops", arguments: { project, ops: [{ opId: `push-e2e-${Date.now()}`, type: "enable_brick", brickId: "audit-trail" }] } },
      },
    });
    expect(proposed.status()).toBe(200);
    const rpc = (await proposed.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(rpc.result.isError, rpc.result.content[0]?.text).not.toBe(true);
    const proposalId = (JSON.parse(rpc.result.content[0]!.text) as { proposalId: string }).proposalId;

    // A synthetic push, delivered to the real service worker.
    const cdp = await context.newCDPSession(page);
    const registrationId = new Promise<string>((resolveId) => {
      cdp.on("ServiceWorker.workerRegistrationUpdated", (event: { registrations: Array<{ registrationId: string; scopeURL: string; isDeleted: boolean }> }) => {
        const reg = event.registrations.find((r) => r.scopeURL === "http://127.0.0.1:4173/" && !r.isDeleted);
        if (reg) resolveId(reg.registrationId);
      });
    });
    await cdp.send("ServiceWorker.enable");
    // Headless Chromium can't display notifications (showNotification answers "No notification permission" whatever
    // the context grants), so the real worker's showNotification is recorded instead of displayed. Everything before it,
    // the push event and the worker's payload checks, is the browser's own.
    const worker = context.serviceWorkers().find((w) => w.url() === "http://127.0.0.1:4173/sw.js")!;
    await worker.evaluate(() => {
      const g = self as unknown as { registration: ServiceWorkerRegistration; __shown: Array<{ title: string; options: NotificationOptions }> };
      g.__shown = [];
      g.registration.showNotification = async (title: string, options: NotificationOptions = {}) => {
        g.__shown.push({ title, options });
      };
    });
    const link = `/p/${project}/inbox/${proposalId}`;
    await cdp.send("ServiceWorker.deliverPushMessage", {
      origin: "http://127.0.0.1:4173",
      registrationId: await registrationId,
      data: JSON.stringify({ title: "An agent suggested a change", url: link }),
    });
    const shown = async () =>
      worker.evaluate(() =>
        (self as unknown as { __shown: Array<{ title: string; options: NotificationOptions }> }).__shown.map((n) => ({
          title: n.title,
          body: n.options.body ?? "",
          tag: n.options.tag,
          data: n.options.data as unknown,
          keys: Object.keys(n.options).sort(),
        })),
      );
    await expect.poll(shown, { timeout: 15_000 }).toEqual([
      {
        title: "An agent suggested a change",
        body: "",
        tag: `studio-project:${project}`,
        data: { url: `http://127.0.0.1:4173${link}` },
        keys: ["data", "tag"],
      },
    ]);
    // An unexpected payload shows nothing more.
    await cdp.send("ServiceWorker.deliverPushMessage", {
      origin: "http://127.0.0.1:4173",
      registrationId: await registrationId,
      data: JSON.stringify({ title: "Phish", url: "https://evil.example/p/x/inbox/y" }),
    });
    await page.waitForTimeout(500);
    expect((await shown()).map((n) => n.title)).toEqual(["An agent suggested a change"]);

    // The notification's link lands on the Inbox item, which the app loads itself.
    const [notice] = await shown();
    await page.goto((notice!.data as { url: string }).url);
    await expect.poll(() => new URL(page.url()).pathname).toBe(link);
    await expect(page.getByTestId("inbox-detail")).toBeVisible({ timeout: 15_000 });

    // Turn push off (from the Connect an agent sheet again): the device is gone and the worker unregistered.
    await page.goto(`/p/${project}/agents?connect=1`);
    await expect(sheet).toBeVisible({ timeout: 15_000 });
    const token2 = await issueToken(page);
    await request.post("/mcp", {
      headers: { authorization: `Bearer ${token2}` },
      data: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_blueprint_summary", arguments: { project } } },
    });
    await expect(control).toHaveAttribute("data-state", "on", { timeout: 15_000 });
    await control.getByTestId("push-control-toggle").click();
    await expect(control).toHaveAttribute("data-state", "off", { timeout: 15_000 });
    await expect(control.getByTestId("push-devices-empty")).toBeVisible();
    expect(await listDevices()).toEqual([]);
    await expect.poll(() => page.evaluate(() => navigator.serviceWorker.getRegistrations().then((r) => r.length))).toBe(0);
  });
});
