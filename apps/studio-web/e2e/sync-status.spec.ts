// Story 7.9: honest sync status. The project WebSocket is routed through Playwright, so the test can drop it (and refuse
// the reconnects) or let it through. A drop that lasts shows the chip's Offline marker and the offline banner within 5
// seconds; the reconnect clears both. A blip (closed and reopened at once) shows nothing. The browser going offline is
// Offline at once. Saving shows on the chip while a commit is in flight. Signing out while offline lands on /sign-in
// with no banner. Axe and the tells run on the bar and the banner, and on the gallery's sync states.
import AxeBuilder from "@axe-core/playwright";
import { expect, studioTest } from "./studio-test.ts";
import type { Page, WebSocketRoute } from "@playwright/test";
import { pickProject } from "./shell-helpers.ts";
import { countTells, measureTells } from "./tells.ts";

const test = studioTest();

const ALICE = { email: "alice@example.com", password: "password12345" };
const PROJECT = "acme-saas";

/**
 * Routes the project socket: `through` proxies it to the server, `refuse` closes each new one before it opens. An outage
 * also fails Studio's API requests at the network level (sign-in and sign-out excepted, so the sign-out case can run):
 * under the review's model a dropped socket alone is not offline while the server still answers HTTP.
 */
async function routeProjectSocket(page: Page) {
  const state = { mode: "through" as "through" | "refuse", open: [] as WebSocketRoute[], attempts: 0 };
  await page.routeWebSocket(/\/api\/projects\/[^/]+\/ws/, (ws) => {
    state.attempts += 1;
    if (state.mode === "refuse") {
      ws.close({ code: 1011, reason: "test: refused" });
      return;
    }
    ws.connectToServer();
    state.open.push(ws);
  });
  return {
    state,
    /** Starts or ends an outage: API requests fail with no response, and new sockets are refused. */
    async outage(on: boolean) {
      state.mode = on ? "refuse" : "through";
      if (on) await page.route(OUTAGE, (route) => route.abort("internetdisconnected"));
      else await page.unroute(OUTAGE);
    },
    /** Closes every open socket from the server side. */
    async drop() {
      const open = state.open.splice(0);
      for (const ws of open) await ws.close({ code: 1006, reason: "test: dropped" });
    },
  };
}

const OUTAGE = /\/api\/(?!auth\/)/;

async function signIn(page: Page) {
  await page.goto("/");
  const authScreen = page.getByTestId("auth-screen");
  const shell = page.getByTestId("studio-shell");
  await expect(authScreen.or(shell)).toBeVisible({ timeout: 15_000 });
  if (await authScreen.isVisible()) {
    await page.getByTestId("auth-email-input").fill(ALICE.email);
    await page.getByTestId("auth-password-input").fill(ALICE.password);
    await page.getByTestId("auth-submit-button").click();
  }
  await expect(shell).toBeVisible({ timeout: 15_000 });
  await pickProject(page, PROJECT);
  await expect(page.getByTestId("view-overview")).toBeVisible({ timeout: 15_000 });
}

/** Records, in the page, whether the offline banner or marker ever appears from now on. */
async function watchForOffline(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __offlineSeen?: boolean };
    w.__offlineSeen = false;
    const check = () => {
      if (document.querySelector('[data-testid="offline-banner"], [data-sync="offline"]')) w.__offlineSeen = true;
    };
    new MutationObserver(check).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-sync"] });
  });
  return () => page.evaluate(() => Boolean((window as unknown as { __offlineSeen?: boolean }).__offlineSeen));
}

async function expectAxeClean(page: Page, include: string) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).include(include).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
}

async function expectNoTells(page: Page, scope: string) {
  const findings = await measureTells(page, scope);
  expect(countTells(findings), `${scope}: ${findings.map((f) => `${f.tell} ${f.signature} "${f.sample}"`).join("\n")}`).toEqual({});
}

test.describe("Story 7.9: honest sync status", () => {
  test("a dropped project socket shows Offline and the banner within 5s; the reconnect clears both", async ({ page }) => {
    const socket = await routeProjectSocket(page);
    await signIn(page);
    const chip = page.getByTestId("env-chip");
    const banner = page.getByTestId("offline-banner");
    await expect.poll(() => socket.state.open.length, { timeout: 15_000 }).toBeGreaterThan(0);
    await expect(chip).toHaveAttribute("data-sync", "saved");
    await expect(page.getByTestId("sync-status-marker")).toHaveCount(0);
    await expect(banner).toHaveCount(0);
    // sync status is in the environment chip only (story 13.1 removed the legacy page toolbar)
    await expect(page.getByTestId("sync-status-chip")).toHaveCount(0);
    const mainTop = await page.getByTestId("main-area").evaluate((el) => el.getBoundingClientRect().top);

    // drop it, and refuse every reconnect
    await socket.outage(true);
    const started = Date.now();
    await socket.drop();
    await expect(chip).toHaveAttribute("data-sync", "offline", { timeout: 5_000 });
    await expect(banner).toBeVisible({ timeout: 1_000 });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThanOrEqual(5_000);
    expect(socket.state.attempts).toBeGreaterThan(1);
    await expect(page.getByTestId("sync-status-marker")).toHaveText("·Offline");
    await expect(chip).toContainText("Offline");
    await expect(page.getByTestId("offline-banner-region")).toHaveAttribute("role", "status");
    await expect(banner).toHaveText("You're offline.Changes you make now won't be saved until Studio reconnects.");
    await expect(banner.getByRole("button")).toHaveCount(0);
    // the only layout change is the banner's own height
    const bannerHeight = await page.getByTestId("offline-banner-region").evaluate((el) => el.getBoundingClientRect().height);
    const mainTopOffline = await page.getByTestId("main-area").evaluate((el) => el.getBoundingClientRect().top);
    expect(Math.round(mainTopOffline - mainTop)).toBe(Math.round(bannerHeight));
    await expectAxeClean(page, '[data-testid="studio-topbar"]');
    await expectAxeClean(page, '[data-testid="offline-banner-region"]');
    await expectNoTells(page, '[data-testid="studio-topbar"]');
    await expectNoTells(page, '[data-testid="offline-banner-region"]');

    // let it through again: the next reconnect (at most 2s apart) clears both
    await socket.outage(false);
    await expect(chip).toHaveAttribute("data-sync", "saved", { timeout: 5_000 });
    await expect(banner).toHaveCount(0);
    await expect(page.getByTestId("sync-status-marker")).toHaveCount(0);
    // An HTTP answer may end Offline before the socket's next attempt; the socket follows.
    await expect.poll(() => socket.state.open.length, { timeout: 10_000 }).toBeGreaterThan(0);
    await expect(chip).toHaveAttribute("data-sync", "saved");
  });

  test("a blip (closed and reopened at once) shows nothing", async ({ page }) => {
    const socket = await routeProjectSocket(page);
    await signIn(page);
    await expect.poll(() => socket.state.open.length, { timeout: 15_000 }).toBeGreaterThan(0);
    const seen = await watchForOffline(page);
    await socket.drop();
    await expect.poll(() => socket.state.open.length, { timeout: 5_000 }).toBeGreaterThan(0);
    await page.waitForTimeout(6_000);
    expect(await seen()).toBe(false);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-sync", "saved");
  });

  test("the browser going offline is Offline at once; back online clears it", async ({ page, context }) => {
    await signIn(page);
    const chip = page.getByTestId("env-chip");
    await expect(chip).toHaveAttribute("data-sync", "saved");
    await context.setOffline(true);
    await expect(chip).toHaveAttribute("data-sync", "offline", { timeout: 1_000 });
    await expect(page.getByTestId("offline-banner")).toBeVisible();
    await context.setOffline(false);
    await expect(chip).toHaveAttribute("data-sync", "saved", { timeout: 5_000 });
    await expect(page.getByTestId("offline-banner")).toHaveCount(0);
  });

  test("Saving shows on the chip while a commit is in flight, and goes when it settles (here, refused)", async ({ page }) => {
    await signIn(page);
    const chip = page.getByTestId("env-chip");
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(`**/api/projects/${PROJECT}/ops`, async (route) => {
      await held;
      await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "internal", message: "Test refusal" } }) });
    });
    await page.evaluate(() => {
      const store = (window as unknown as { __STUDIO_STORE__: { getState: () => { commitOps: (ops: unknown[], summary: string) => Promise<unknown> } } })
        .__STUDIO_STORE__;
      void store.getState().commitOps([{ type: "enable_brick", brickId: "audit-trail", config: {} }], "Turn on audit trail");
    });
    await expect(chip).toHaveAttribute("data-sync", "saving");
    await expect(page.getByTestId("sync-status-marker")).toHaveText("·Saving…");
    await expect(page.getByTestId("offline-banner")).toHaveCount(0);
    await expectNoTells(page, '[data-testid="studio-topbar"]');
    release();
    await expect(chip).toHaveAttribute("data-sync", "saved");
    await expect(page.getByTestId("sync-status-marker")).toHaveCount(0);
  });

  test("signing out while offline lands on /sign-in with no banner", async ({ page }) => {
    const socket = await routeProjectSocket(page);
    await signIn(page);
    await expect.poll(() => socket.state.open.length, { timeout: 15_000 }).toBeGreaterThan(0);
    await socket.outage(true);
    await socket.drop();
    await expect(page.getByTestId("offline-banner")).toBeVisible({ timeout: 5_000 });
    await page.getByTestId("account-menu-trigger").click();
    await page.getByRole("menu").getByTestId("account-sign-out").click();
    await expect(page).toHaveURL(/\/sign-in$/, { timeout: 15_000 });
    await expect(page.getByTestId("auth-screen")).toBeVisible();
    await expect(page.getByTestId("offline-banner")).toHaveCount(0);
    await expect(page.getByTestId("offline-banner-region")).toHaveCount(0);
  });

  test("the gallery shows the chip Saved, Saving and Offline, and the banner; axe and tells", async ({ page }) => {
    await page.goto("/_gallery");
    const section = page.getByTestId("gallery-shell-sync");
    await expect(section).toBeVisible();
    await expect(page.getByTestId("gallery-shell-sync-saved").getByTestId("env-chip")).toHaveAttribute("data-sync", "saved");
    await expect(page.getByTestId("gallery-shell-sync-saved").getByTestId("sync-status-marker")).toHaveCount(0);
    await expect(page.getByTestId("gallery-shell-sync-saving").getByTestId("sync-status-marker")).toHaveText("·Saving…");
    await expect(page.getByTestId("gallery-shell-sync-offline").getByTestId("sync-status-marker")).toHaveText("·Offline");
    await expect(page.getByTestId("gallery-shell-sync-banner").getByTestId("offline-banner")).toContainText("You're offline.");
    await expectAxeClean(page, '[data-testid="gallery-shell-sync"]');
    await expectNoTells(page, '[data-testid="gallery-shell-sync"]');
  });

  test("reduced motion: nothing on the chip or the banner animates", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/_gallery");
    const animated = await page.getByTestId("gallery-shell-sync").evaluate((root) =>
      Array.from(root.querySelectorAll<HTMLElement>('[data-testid="sync-status-marker"] *, [data-testid="offline-banner"] *'))
        .filter((el) => getComputedStyle(el).animationName !== "none")
        .map((el) => el.outerHTML.slice(0, 80)),
    );
    expect(animated).toEqual([]);
  });
});
