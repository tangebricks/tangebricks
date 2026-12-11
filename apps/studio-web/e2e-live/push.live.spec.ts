// Story 12.12, live: push with the tab closed, on a deployed Studio that has a VAPID pair. Runs only when STUDIO_LIVE_URL
// is set and STUDIO_LIVE_PUSH=1 (it opens a real Google Chrome window and receives a real push through FCM):
//
//   STUDIO_LIVE_URL=<url> STUDIO_LIVE_PUSH=1 STUDIO_LIVE_PUSH_RESULT=<file> \
//     pnpm exec playwright test --project live apps/studio-web/e2e-live/push.live.spec.ts
//
// Google Chrome (channel chrome, headed: Chromium builds may not reach the browser push service) signs up, allows
// notifications, connects an agent and turns push on from the control in the Connect an agent sheet (12.6). Then every
// Studio tab is closed while the browser keeps running, and the agent suggests a change over MCP. The service worker gets
// the push from FCM and shows the notification: its title is the owner's format (`<project>: agent "<name>" suggests a
// change`), its body is empty, and its only data is the item's deep link. The push payload the worker received is
// recorded too: exactly { title, url }. A test can't click an OS notification, so the click is a dispatched
// notificationclick in the worker when Chrome lets it open a window, and otherwise the notification's link opened in a
// signed-out tab (recorded which); either way, it lands on the item after sign-in. Last, the browser unsubscribes and the
// agent suggests again past the one-minute coalescing: FCM's 410 removes the device from Studio.
//
// STUDIO_LIVE_PUSH_RESULT gets the run's observations as JSON (no host, endpoint or key).
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, expect, test } from "@playwright/test";
import type { BrowserContext, Page, Worker } from "@playwright/test";
import { retrying, retryWhenUnreachable } from "./session-retry.ts";

const liveUrl = process.env.STUDIO_LIVE_URL;
test.skip(!liveUrl || process.env.STUDIO_LIVE_PUSH !== "1", "STUDIO_LIVE_URL is not set, or STUDIO_LIVE_PUSH is not 1");

const COALESCE_MS = 61_000;

test("a new suggestion reaches Chrome as a push with every Studio tab closed", async () => {
  test.setTimeout(1_200_000);
  const origin = new URL(liveUrl!).origin;
  const suffix = randomBytes(4).toString("hex");
  const project = `push-${suffix}`;
  const email = `push-${suffix}@example.com`;
  const password = `pw-${randomBytes(12).toString("hex")}`;
  const started = Date.now();
  const rows: Array<{ row: string; result: unknown }> = [];
  const out = process.env.STUDIO_LIVE_PUSH_RESULT;
  const hide = (value: unknown) =>
    JSON.parse(
      JSON.stringify(value ?? null)
        .split(origin)
        .join("<studio>"),
    ) as unknown;
  const record = (row: string, result: unknown) => {
    rows.push({ row, result: hide(result) });
    console.log(`[${Math.round((Date.now() - started) / 1000)}s] ${row}: ${JSON.stringify(hide(result))}`);
    if (out) writeFileSync(out, `${JSON.stringify({ project: "push-<suffix>", complete: false, rows }, null, 2)}\n`);
  };

  const profile = mkdtempSync(join(tmpdir(), "studio-push-live-"));
  const context: BrowserContext = await chromium.launchPersistentContext(profile, {
    channel: "chrome",
    headless: false,
    baseURL: liveUrl,
    viewport: { width: 1280, height: 860 },
  });
  try {
    await context.grantPermissions(["notifications", "clipboard-read", "clipboard-write"], { origin });
    const page = await context.newPage();
    retryWhenUnreachable(page);
    // What the page saw while signing up (paths and statuses only): the first live run stayed on /?newProject= with no
    // clue why, so a failure here now says what the browser got.
    const seenBySignUp: string[] = [];
    const noteSeen = (line: string) => {
      if (seenBySignUp.length < 60) seenBySignUp.push(line.split(origin).join("<studio>").slice(0, 200));
    };
    page.on("pageerror", (error) => noteSeen(`pageerror ${String(error)}`));
    page.on("console", (message) => {
      if (message.type() === "error") noteSeen(`console ${message.text()}`);
    });
    page.on("requestfailed", (request) => noteSeen(`failed ${request.method()} ${request.url()} ${request.failure()?.errorText ?? ""}`));
    page.on("response", (response) => {
      if (response.url().includes("/api/")) noteSeen(`${response.status()} ${response.request().method()} ${new URL(response.url()).pathname}`);
    });

    // Sign up and make the project. A URL wait is a poll, so Retry on "couldn't reach the server" is clicked by
    // `retrying`; one reload if nothing has moved after 45 s.
    await page.goto(`/?newProject=${project}`);
    const atSignIn = () => /\/sign-in\?redirect=/.test(page.url());
    await expect
      .poll(retrying(page, atSignIn), { timeout: 45_000 })
      .toBe(true)
      .catch(() => undefined);
    if (!atSignIn()) {
      record("sign-in redirect slow, reloading", { url: new URL(page.url()).pathname, seen: seenBySignUp });
      await page.reload();
    }
    await expect.poll(retrying(page, atSignIn), { timeout: 90_000, message: JSON.stringify(seenBySignUp) }).toBe(true);
    await page.getByTestId("auth-tab-signup").click();
    await page.getByTestId("auth-name-input").fill("Push");
    await page.getByTestId("auth-email-input").fill(email);
    await page.getByTestId("auth-password-input").fill(password);
    await page.getByTestId("auth-submit-button").click();
    await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 90_000 });
    await page.getByTestId("project-switcher").click();
    await page.getByTestId("new-project-button").click();
    // Story 13.2: the name step starts from the `?newProject=` name; Create project makes it.
    await page.getByTestId("new-project-create").click();
    await expect
      .poll(
        retrying(page, () => new URL(page.url()).pathname),
        { timeout: 60_000 },
      )
      .toBe(`/p/${project}/overview`);
    record("signed up, project made", { browser: context.browser()?.version() ?? "persistent Chrome" });

    const devices = async (from: Page) => {
      const me = (await (await from.request.get("/api/auth/me", { headers: { origin } })).json()) as { orgs: Array<{ id: string }> };
      const all: Array<{ id: string; pushService: string }> = [];
      for (const org of me.orgs) {
        const res = await from.request.get(`/api/orgs/${org.id}/push/subscriptions`, { headers: { origin } });
        expect(res.status()).toBe(200);
        all.push(...((await res.json()) as { devices: Array<{ id: string; pushService: string }> }).devices);
      }
      return all;
    };

    // Connect an agent: its token from the sheet's copied command; one MCP call connects it.
    await page.goto(`/p/${project}/agents?connect=1`);
    const sheet = page.getByRole("dialog", { name: "Connect an agent" });
    await expect(sheet).toBeVisible({ timeout: 30_000 });
    await sheet.getByTestId("connect-agent-issue").click();
    await expect(sheet.getByTestId("connect-agent-sheet")).toHaveAttribute("data-step", "waiting", { timeout: 60_000 });
    await sheet.getByTestId("connect-agent-copy-claude-code").click();
    const command = await page.evaluate(() => navigator.clipboard.readText());
    const token = /Bearer ([^"\s]+)"/.exec(command)![1]!;
    let rpc = 1;
    const mcp = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(`${origin}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: rpc++, method: "tools/call", params: { name, arguments: args } }),
        signal: AbortSignal.timeout(90_000),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
      expect(body.result.isError, body.result.content[0]?.text).not.toBe(true);
      return JSON.parse(body.result.content[0]!.text) as Record<string, unknown>;
    };
    await mcp("get_blueprint_summary", { project });

    // Push on, from the control the sheet shows once notifications are allowed.
    const control = sheet.getByTestId("push-control");
    await expect(control).toHaveAttribute("data-state", "off", { timeout: 60_000 });
    await control.getByTestId("push-control-toggle").click();
    await expect(control).toHaveAttribute("data-state", "on", { timeout: 60_000 });
    const listed = await devices(page);
    expect(listed).toHaveLength(1);
    expect(listed[0]!.pushService).toBe("fcm.googleapis.com");
    // The agent's name as Studio holds it (the token's client name), which the title quotes.
    let agentName: string | null = null;
    const me = (await (await page.request.get("/api/auth/me", { headers: { origin } })).json()) as { orgs: Array<{ id: string }> };
    for (const org of me.orgs) {
      const res = await page.request.get(`/api/orgs/${org.id}/mcp-tokens`, { headers: { origin } });
      if (res.status() !== 200) continue;
      const tokens = ((await res.json()) as { tokens: Array<{ projectId: string | null; clientName: string }> }).tokens;
      agentName = tokens.find((t) => t.projectId === project)?.clientName ?? agentName;
    }
    record("push on", { devices: listed.length, pushService: listed[0]!.pushService });

    // The service worker: record every push payload it gets (Playwright's handle on it, while the browser runs).
    // The newest handle first: a stopped worker's handle is dead, and Chrome starts a new one for the push.
    const studioWorker = async (): Promise<Worker> => {
      const found = [...context.serviceWorkers()].reverse().find((w) => w.url().startsWith(origin));
      return found ?? (await context.waitForEvent("serviceworker", { predicate: (w) => w.url().startsWith(origin), timeout: 60_000 }));
    };
    // Each worker instance is instrumented: the push payloads it gets, and each showNotification call it makes with how
    // it ended. Chrome on Windows hands notifications to the system, and getNotifications() can list none of them, so
    // the worker's own call is the record of what it showed.
    const instrument = (w: Worker) =>
      w.evaluate(() => {
        type Options = { body?: string; tag?: string; data?: unknown };
        const scope = self as unknown as {
          __pxPayloads?: Array<string | null>;
          __pxShown?: Array<{ title: string; body: string; tag: string; data: unknown; outcome: string }>;
          registration: { showNotification: (title: string, options?: Options) => Promise<void> };
          addEventListener: (t: string, f: (e: { data: { text(): string } | null }) => void) => void;
        };
        if (scope.__pxPayloads) return;
        scope.__pxPayloads = [];
        scope.__pxShown = [];
        const show = scope.registration.showNotification.bind(scope.registration);
        scope.registration.showNotification = async (title: string, options?: Options) => {
          const entry = { title, body: options?.body ?? "", tag: options?.tag ?? "", data: options?.data ?? null, outcome: "pending" };
          scope.__pxShown!.push(entry);
          try {
            await show(title, options);
            entry.outcome = "shown";
          } catch (error) {
            entry.outcome = `error: ${String(error).slice(0, 100)}`;
            throw error;
          }
        };
        scope.addEventListener("push", (event) => scope.__pxPayloads!.push(event.data ? event.data.text() : null));
      });
    context.on("serviceworker", (w) => {
      if (w.url().startsWith(origin)) void instrument(w).catch(() => undefined);
    });
    await instrument(await studioWorker());

    // Every Studio tab closed; the browser keeps running. One blank tab stays open, as a person's other tabs would:
    // Chrome on Windows quits with its last window, and a quit browser gets no push.
    const blank = await context.newPage();
    await blank.goto("about:blank");
    for (const open of context.pages()) if (open !== blank) await open.close();
    expect(context.pages().filter((p) => p.url().startsWith(origin))).toHaveLength(0);
    record("every Studio tab closed", { studioTabs: 0, otherTabs: ["about:blank"], serviceWorkers: context.serviceWorkers().length });

    // The agent suggests a change.
    const first = await mcp("apply_ops", { project, ops: [{ opId: `push-${suffix}-1`, type: "set_metadata", metadata: { displayName: "Push check" } }] });
    const proposalId = String(first.proposalId);
    const suggestedAt = Date.now();
    type Shown = { title: string; body: string; tag: string; data: unknown };
    type Seen = { listed: Shown[]; calls: Array<Shown & { outcome: string }>; payloads: Array<string | null> };
    const shown = async (): Promise<Seen> => {
      const handles = [...context.serviceWorkers()].reverse().filter((w) => w.url().startsWith(origin));
      for (const w of handles.length > 0 ? handles : [await studioWorker().catch(() => null)].filter((w): w is Worker => w !== null)) {
        const read = await w
          .evaluate(async () => {
            const scope = self as unknown as {
              __pxPayloads?: Array<string | null>;
              __pxShown?: Array<{ title: string; body: string; tag: string; data: unknown; outcome: string }>;
              registration: { getNotifications(): Promise<Array<{ title: string; body: string; tag: string; data: unknown }>> };
            };
            const list = await scope.registration.getNotifications();
            return {
              listed: list.map((n) => ({ title: n.title, body: n.body, tag: n.tag, data: n.data })),
              calls: scope.__pxShown ?? [],
              payloads: scope.__pxPayloads ?? [],
            };
          })
          .catch(() => null);
        if (read && (read.listed.length > 0 || read.calls.length > 0)) return read;
      }
      return { listed: [], calls: [], payloads: [] };
    };
    let seen: Seen = { listed: [], calls: [], payloads: [] };
    await expect
      .poll(
        async () => {
          seen = await shown();
          return seen.listed.length > 0 || seen.calls.some((c) => c.outcome === "shown");
        },
        { timeout: 180_000, intervals: [2_000] },
      )
      .toBe(true);
    const notifications = seen.listed.length > 0 ? seen.listed : seen.calls.filter((c) => c.outcome === "shown");
    expect(notifications).toHaveLength(1);
    const shownBy = seen.listed.length > 0 ? "registration.getNotifications()" : "the worker's showNotification call, which resolved";
    const note = notifications[0]!;
    const deepLink = `${origin}/p/${project}/inbox/${proposalId}`;
    expect(note.title).toMatch(/^.+: agent ".+" suggests a change$/);
    expect(note.title.startsWith(`${project}: `)).toBe(true);
    if (agentName) expect(note.title).toBe(`${project}: agent "${agentName}" suggests a change`);
    expect(note.body).toBe("");
    expect(note.tag).toBe(`studio-project:${project}`);
    expect(note.data).toEqual({ url: deepLink });
    const payloads = seen.payloads.filter((p): p is string => typeof p === "string").map((p) => JSON.parse(p) as Record<string, unknown>);
    for (const payload of payloads) {
      expect(Object.keys(payload)).toEqual(["title", "url"]);
      expect(payload).toEqual({ title: note.title, url: `/p/${project}/inbox/${proposalId}` });
    }
    record("notification shown with every tab closed", {
      secondsAfterTheSuggestion: Math.round((Date.now() - suggestedAt) / 1000),
      title: note.title.replace(project, "push-<suffix>"),
      body: note.body,
      tag: "studio-project:push-<suffix>",
      dataUrl: "/p/push-<suffix>/inbox/<proposal>",
      payloadsSeenByTheWorker: payloads.map((p) => Object.keys(p)),
      shownBy,
    });

    // The click. Signed out first, so the item opens after sign-in.
    await context.clearCookies();
    const opened = context.waitForEvent("page", { timeout: 15_000 }).catch(() => null);
    const dispatched = await (
      await studioWorker()
    )
      .evaluate(async () => {
        const scope = self as unknown as {
          registration: { getNotifications(): Promise<unknown[]> };
          dispatchEvent(e: unknown): boolean;
        };
        const [n] = await scope.registration.getNotifications();
        const Ctor = (self as unknown as { NotificationEvent: new (t: string, i: unknown) => unknown }).NotificationEvent;
        scope.dispatchEvent(new Ctor("notificationclick", { notification: n }));
        return true;
      })
      .catch((error: unknown) => String(error).slice(0, 120));
    let itemPage = await opened;
    const how = itemPage
      ? "the worker's notificationclick opened the window"
      : "the notification's link opened in a new tab (Chrome refused openWindow from a dispatched click)";
    if (!itemPage) {
      itemPage = await context.newPage();
      await itemPage.goto(String((note.data as { url: string }).url));
    }
    retryWhenUnreachable(itemPage);
    await expect(itemPage).toHaveURL(/\/sign-in\?redirect=/, { timeout: 60_000 });
    await itemPage.getByTestId("auth-email-input").fill(email);
    await itemPage.getByTestId("auth-password-input").fill(password);
    await itemPage.getByTestId("auth-submit-button").click();
    await expect
      .poll(
        retrying(itemPage, () => new URL(itemPage!.url()).pathname),
        { timeout: 90_000 },
      )
      .toBe(`/p/${project}/inbox/${proposalId}`);
    await expect(itemPage.getByTestId("inbox-detail")).toBeVisible({ timeout: 60_000 });
    record("the click lands on the item after sign-in", { how, dispatched: dispatched === true ? "dispatched" : "not dispatched" });

    // The browser unsubscribes; the next push gets FCM's 410 and Studio removes the device.
    const unsubscribed = await itemPage.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.getSubscription();
      return subscription ? subscription.unsubscribe() : false;
    });
    expect(unsubscribed).toBe(true);
    expect(await devices(itemPage)).toHaveLength(1);
    let sends = 0;
    for (; sends < 3;) {
      await itemPage.waitForTimeout(Math.max(0, COALESCE_MS - (Date.now() - suggestedAt)) + sends * COALESCE_MS);
      sends += 1;
      await mcp("apply_ops", {
        project,
        ops: [{ opId: `push-${suffix}-dead-${sends}`, type: "set_metadata", metadata: { displayName: `Push check ${sends}` } }],
      });
      const gone = await expect
        .poll(async () => (await devices(itemPage!)).length, { timeout: 45_000, intervals: [3_000] })
        .toBe(0)
        .then(() => true)
        .catch(() => false);
      if (gone) break;
    }
    expect(await devices(itemPage)).toHaveLength(0);
    record("unsubscribed in the browser; the next push's 410 removed the device", { sendsAfterUnsubscribe: sends, devices: 0 });
    if (out) writeFileSync(out, `${JSON.stringify({ project: "push-<suffix>", complete: true, rows }, null, 2)}\n`);
  } finally {
    await context.close();
    rmSync(profile, { recursive: true, force: true });
  }
});
