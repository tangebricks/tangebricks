// Story 7.14: the account menu and sign-out. The avatar ("Account: <name>") opens a header with the user's name, email
// and role in the current org, Switch org, Members (disabled, with its reason) and Sign out; Esc returns focus to it.
// Sign out ends the server session (the old cookie is then refused), closes the live project socket, wipes the client
// and replaces the page with /sign-in (no redirect); Back then shows no project data. A sign-out the server does not
// confirm keeps the user signed in and says so, with Retry. A signed-out deep link goes to /sign-in?redirect=<it> and
// back to it after sign-in; an unsafe redirect goes to /. A second account sees none of the first one's projects,
// recent items or remembered places. Axe on the open menu and the tells on the bar and the toast, in the app and in
// the gallery (the tells press Tab, which closes an open menu).
import AxeBuilder from "@axe-core/playwright";
import { request } from "@playwright/test";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { countTells, measureTells } from "./tells.ts";

const test = studioTest();

const ALICE = { email: "alice@example.com", password: "password12345" };
const VIEWER = { email: "viewer@example.com", password: "viewerpass123" };
const DEEP_LINK = "/p/acme-saas/workflows/wf-billing?step=node-pick";

const path = (page: Page) => new URL(page.url()).pathname;
const pathAndSearch = (page: Page) => `${new URL(page.url()).pathname}${new URL(page.url()).search}`;

interface StoreView {
  user: unknown;
  orgs: unknown[];
  projects: Array<{ project: string }>;
  activeProjectId: string | null;
  projectState: unknown;
}

/** The dev build's store (the e2e suite runs the dev server), as plain data. */
function storeState(page: Page): Promise<StoreView> {
  return page.evaluate(() => {
    const s = (window as unknown as { __STUDIO_STORE__: { getState: () => StoreView } }).__STUDIO_STORE__.getState();
    return { user: s.user, orgs: s.orgs, projects: s.projects, activeProjectId: s.activeProjectId, projectState: s.projectState };
  });
}

/** Opens `url` signed out, lands on /sign-in?redirect=<url>, signs in there and waits for the shell. */
async function signInThrough(page: Page, url: string, who = ALICE) {
  await page.goto(url);
  await expect(page).toHaveURL(/\/sign-in\?redirect=/, { timeout: 15_000 });
  await signInHere(page, who);
}

async function signInHere(page: Page, who = ALICE) {
  await page.getByTestId("auth-email-input").fill(who.email);
  await page.getByTestId("auth-password-input").fill(who.password);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
}

async function openAccountMenu(page: Page) {
  await page.getByTestId("account-menu-trigger").click();
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  return menu;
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

const PROJECT_DATA = '[data-testid="studio-shell"], [data-testid^="view-"], [data-testid="inspector-node-id"], [data-testid="project-switcher"]';

/** From now on, in this document and any the tab loads next, notes whether any project data appears. */
async function watchForProjectData(page: Page) {
  const watch = (selector: string) => {
    sessionStorage.setItem("e2e:watch-project-data", selector);
    const observe = () =>
      new MutationObserver(() => {
        if (document.querySelector(selector)) sessionStorage.setItem("e2e:project-data-shown", "1");
      }).observe(document.documentElement, { childList: true, subtree: true });
    if (document.documentElement) observe();
  };
  await page.addInitScript(() => {
    const selector = sessionStorage.getItem("e2e:watch-project-data");
    if (!selector) return;
    new MutationObserver(() => {
      if (document.querySelector(selector)) sessionStorage.setItem("e2e:project-data-shown", "1");
    }).observe(document, { childList: true, subtree: true });
  });
  await page.evaluate(watch, PROJECT_DATA);
}

async function projectDataShown(page: Page): Promise<boolean> {
  return page.evaluate(() => sessionStorage.getItem("e2e:project-data-shown") === "1");
}

/** The cookies the browser holds for Studio, as a Cookie header. */
async function cookieHeader(page: Page): Promise<string> {
  const cookies = await page.context().cookies();
  return cookies.map((c) => `${c.name}=${c.value}`).join("; ");
}

/** /api/auth/me with exactly these cookies, from outside the browser. */
async function meWith(cookie: string, baseURL: string): Promise<number> {
  const api = await request.newContext({ baseURL, extraHTTPHeaders: { cookie } });
  const res = await api.get("/api/auth/me");
  const status = res.status();
  await api.dispose();
  return status;
}

test.describe("Story 7.14: the account menu", () => {
  test("opens on who is signed in, Switch org, Members (off, with why) and Sign out; Esc returns focus; axe and tells", async ({ page }) => {
    await signInThrough(page, "/p/acme-saas/overview");
    const me = (await (await page.request.get("/api/auth/me")).json()) as { user: { name: string; email: string } };
    const trigger = page.getByTestId("account-menu-trigger");
    await expect(trigger).toHaveAccessibleName(`Account: ${me.user.name}`);

    // Enter opens it
    await trigger.focus();
    await page.keyboard.press("Enter");
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    const header = menu.getByTestId("account-menu-header");
    await expect(header).toContainText(me.user.name);
    await expect(header).toContainText(me.user.email);
    await expect(header).toContainText(/Owner in /);
    await expect(header.locator("a")).toHaveCount(0);
    await expect(menu.getByRole("group", { name: "Switch org" })).toBeVisible();
    // Story 11.16: Members is on, and opens Settings on its Members section (checked in settings-members.spec.ts).
    const members = menu.getByTestId("account-members");
    await expect(members).not.toHaveAttribute("aria-disabled", "true");
    await expect(members).toHaveText("Members");
    await expect(menu.getByTestId("account-sign-out")).toHaveText("Sign out");
    await expectAxeClean(page, '[data-slot="menu"]');

    // Esc closes it and focus is back on the avatar
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(trigger).toBeFocused();
    // The tells, on the top bar with the menu closed (the tells' Tab closes an open menu).
    await expectNoTells(page, '[data-testid="studio-topbar"]');
  });

  test("Sign out ends the session, closes the socket and lands on /sign-in; Back shows no project data", async ({ page, baseURL }) => {
    // The page's own WebSockets, read where they live (Playwright does not report a proxied socket's close reliably).
    await page.addInitScript(() => {
      const Native = window.WebSocket;
      const all: WebSocket[] = [];
      (window as unknown as { __projectSockets: WebSocket[] }).__projectSockets = all;
      window.WebSocket = class extends Native {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, protocols);
          if (String(url).includes("/api/projects/")) all.push(this);
        }
      } as typeof WebSocket;
    });
    const projectSockets = () =>
      page.evaluate(() => (window as unknown as { __projectSockets: WebSocket[] }).__projectSockets.map((ws) => ({ url: ws.url, state: ws.readyState })));
    await signInThrough(page, "/p/acme-saas/overview");
    await page.goto(DEEP_LINK);
    await expect(page.getByTestId("inspector-node-id")).toHaveText("node-pick", { timeout: 15_000 });
    await expect
      .poll(async () => (await projectSockets()).some((s) => s.url.includes("/api/projects/acme-saas/ws") && s.state === WebSocket.OPEN), { timeout: 15_000 })
      .toBe(true);
    const oldCookie = await cookieHeader(page);
    expect(await meWith(oldCookie, baseURL!)).toBe(200);

    const menu = await openAccountMenu(page);
    await menu.getByTestId("account-sign-out").click();
    await expect.poll(() => pathAndSearch(page), { timeout: 15_000 }).toBe("/sign-in");
    await expect(page.getByTestId("auth-screen")).toBeVisible();
    await expect(page.getByTestId("studio-shell")).toHaveCount(0);

    // The server ended the session: the old cookie is refused. Every project socket is closed and none reconnects;
    // the client is wiped.
    expect(await meWith(oldCookie, baseURL!)).toBe(401);
    await expect.poll(async () => (await projectSockets()).filter((s) => s.state !== WebSocket.CLOSED).length, { timeout: 15_000 }).toBe(0);
    const socketCount = (await projectSockets()).length;
    await page.waitForTimeout(1_500);
    expect((await projectSockets()).length).toBe(socketCount);
    expect(await storeState(page)).toEqual({ user: null, orgs: [], projects: [], activeProjectId: null, projectState: null });

    // Back (to the page before, another document here): the project URL sends the visitor to sign in, and no project
    // data shows on the way.
    await watchForProjectData(page);
    await page.goBack();
    await expect(page).toHaveURL(/\/sign-in\?redirect=/, { timeout: 15_000 });
    await expect(page.getByTestId("auth-screen")).toBeVisible();
    expect(await projectDataShown(page)).toBe(false);
  });

  test("Back after a sign-out within one document shows no project data either", async ({ page }) => {
    await signInThrough(page, "/p/acme-saas/overview");
    await expect(page.getByTestId("view-overview")).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("sidebar-item-bricks").click();
    await expect.poll(() => path(page)).toBe("/p/acme-saas/bricks");
    const menu = await openAccountMenu(page);
    await menu.getByTestId("account-sign-out").click();
    await expect.poll(() => pathAndSearch(page), { timeout: 15_000 }).toBe("/sign-in");

    await watchForProjectData(page);
    await page.goBack();
    await expect.poll(() => pathAndSearch(page), { timeout: 15_000 }).toBe(`/sign-in?redirect=${encodeURIComponent("/p/acme-saas/overview")}`);
    await expect(page.getByTestId("auth-screen")).toBeVisible();
    expect(await projectDataShown(page)).toBe(false);
  });

  test("a sign-out the server does not confirm keeps the user signed in, says so, and Retry signs out", async ({ page }) => {
    await signInThrough(page, "/p/acme-saas/overview");
    // offline: the request never reaches the server
    await page.route("**/api/auth/sign-out", (route) => route.abort("internetdisconnected"));
    let menu = await openAccountMenu(page);
    await menu.getByTestId("account-sign-out").click();
    const toast = page.locator('[data-slot="toast"]').filter({ hasText: "Couldn't sign out" });
    await expect(toast).toBeVisible();
    await expect(toast).toContainText("You're still signed in. Check your connection and try again.");
    await expect(page.getByTestId("studio-shell")).toBeVisible();
    expect(path(page)).toBe("/p/acme-saas/overview");
    expect((await page.request.get("/api/auth/me")).status()).toBe(200);
    await expectNoTells(page, '[data-slot="toast"]');

    // a 5xx: the same
    await page.unroute("**/api/auth/sign-out");
    await page.route("**/api/auth/sign-out", (route) => route.fulfill({ status: 503, contentType: "application/json", body: '{"message":"unavailable"}' }));
    await toast.getByRole("button", { name: "Dismiss" }).click();
    await expect(toast).toHaveCount(0);
    menu = await openAccountMenu(page);
    await menu.getByTestId("account-sign-out").click();
    await expect(toast).toBeVisible();
    await expect(page.getByTestId("studio-shell")).toBeVisible();

    // Retry, once the server answers: signed out
    await page.unroute("**/api/auth/sign-out");
    await toast.getByRole("button", { name: "Retry" }).click();
    await expect.poll(() => pathAndSearch(page), { timeout: 15_000 }).toBe("/sign-in");
    expect((await page.request.get("/api/auth/me")).status()).toBe(401);
  });

  test("a signed-out deep link goes to sign-in and back to it; an unsafe redirect goes to /", async ({ page }) => {
    await page.goto(DEEP_LINK);
    await expect(page).toHaveURL(/\/sign-in\?redirect=/, { timeout: 15_000 });
    expect(new URL(page.url()).searchParams.get("redirect")).toBe(DEEP_LINK);
    await signInHere(page);
    await expect.poll(() => pathAndSearch(page), { timeout: 15_000 }).toBe(DEEP_LINK);
    await expect(page.getByTestId("inspector-node-id")).toHaveText("node-pick", { timeout: 15_000 });

    const origin = new URL(page.url()).origin;
    for (const unsafe of ["//evil.example/p/x", "https://evil.example/p/x"]) {
      await page.context().clearCookies();
      await page.goto(`/sign-in?redirect=${encodeURIComponent(unsafe)}`);
      await signInHere(page);
      // `/` sends a signed-in user to their first project's page, on Studio's own origin
      await expect.poll(() => path(page).startsWith("/p/"), { message: unsafe, timeout: 15_000 }).toBe(true);
      expect(new URL(page.url()).origin).toBe(origin);
    }
  });

  test("a second account sees none of the first one's projects, recent items or remembered places", async ({ page }) => {
    await signInThrough(page, "/p/acme-saas/overview");
    // A visits a step (the sidebar remembers it) and opens a revision through the palette (a recent item)
    await page.goto(DEEP_LINK);
    await expect(page.getByTestId("inspector-node-id")).toHaveText("node-pick", { timeout: 15_000 });
    await page.getByTestId("sidebar-item-bricks").click();
    await expect.poll(() => path(page)).toBe("/p/acme-saas/bricks");
    await expect(page.getByTestId("sidebar-item-workflows")).toHaveAttribute("href", DEEP_LINK);
    const palette = page.getByRole("dialog", { name: "Command palette" });
    await page.keyboard.press("Control+k");
    await palette.getByRole("combobox").fill("Revision #1");
    await palette
      .getByRole("option", { name: /^Revision #1(?!\d)/ })
      .first()
      .click();
    await expect.poll(() => path(page)).toBe("/p/acme-saas/history/1");
    await page.keyboard.press("Control+k");
    await expect(palette.getByText("Recent")).toBeVisible();
    await page.keyboard.press("Escape");
    const aliceProjects = (await storeState(page)).projects.map((p) => p.project);

    // A signs out; B signs in on the same tab
    const menu = await openAccountMenu(page);
    await menu.getByTestId("account-sign-out").click();
    await expect.poll(() => pathAndSearch(page), { timeout: 15_000 }).toBe("/sign-in");
    await signInHere(page, VIEWER);

    // B's projects are the server's answer for B, nothing kept from A
    const viewerProjects = ((await (await page.request.get("/api/projects")).json()) as { projects: Array<{ project: string }> }).projects.map(
      (p) => p.project,
    );
    const shown = (await storeState(page)).projects.map((p) => p.project);
    expect(shown.sort()).toEqual([...viewerProjects].sort());
    expect(aliceProjects.filter((p) => !viewerProjects.includes(p)).every((p) => !shown.includes(p))).toBe(true);
    const me = (await (await page.request.get("/api/auth/me")).json()) as { user: { name: string } };
    await expect(page.getByTestId("account-menu-trigger")).toHaveAccessibleName(`Account: ${me.user.name}`);

    // no remembered place: Workflows goes to its root; the empty palette has no recent items
    await page.goto("/p/acme-saas/bricks");
    await expect(page.getByTestId("sidebar-item-workflows")).toHaveAttribute("href", "/p/acme-saas/workflows", { timeout: 15_000 });
    await page.keyboard.press("Control+k");
    await expect(palette).toBeVisible();
    await expect(palette.getByText("Recent")).toHaveCount(0);
    await expect(palette.getByText("Type to search pages, bricks, tables and actions.")).toBeVisible();
  });

  test("a 500 from the session check is not a sign-out: the calm error with Retry, the URL kept, and Retry opens the page", async ({ page }) => {
    await signInThrough(page, "/p/acme-saas/overview");
    await page.route("**/api/auth/me", (route) => route.fulfill({ status: 500, contentType: "application/json", body: "{}" }));
    await page.goto(DEEP_LINK);
    const unreachable = page.getByTestId("session-unreachable");
    await expect(unreachable).toBeVisible({ timeout: 15_000 });
    await expect(unreachable.getByText("Studio couldn't reach the server.")).toBeVisible();
    expect(pathAndSearch(page)).toBe(DEEP_LINK);
    await expect(page.getByTestId("auth-screen")).toHaveCount(0);
    await expectAxeClean(page, '[data-testid="session-unreachable"]');
    await expectNoTells(page, '[data-testid="session-unreachable"]');

    await page.unroute("**/api/auth/me");
    await unreachable.getByRole("button", { name: "Retry" }).click();
    await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
    await expect(unreachable).toHaveCount(0);
    expect(pathAndSearch(page)).toBe(DEEP_LINK);
  });
});

test.describe("Story 7.14: the account menu in the gallery", () => {
  test("owner, viewer and a failed sign-out, open, with axe passing and no tells", async ({ page }) => {
    await page.goto("/_gallery");
    await expect(page.getByTestId("gallery")).toBeVisible({ timeout: 15_000 });
    await page.evaluate(() => document.fonts.ready);
    const rows: Array<[string, string]> = [
      ["owner", "Owner in Sample Labs"],
      ["viewer", "Viewer in Partner Co"],
      ["failed-sign-out", "Owner in Sample Labs"],
      ["invited", "Owner in Sample Labs"],
    ];
    for (const [state, role] of rows) {
      const cell = page.getByTestId(`gallery-shell-account-${state}`);
      await expect(cell).toBeVisible();
      await cell.getByTestId("account-menu-trigger").focus();
      await page.keyboard.press("Enter");
      const menu = page.getByRole("menu");
      await expect(menu.getByTestId("account-menu-header")).toHaveText(/Sample User.*sample\.user@example\.com.*/);
      await expect(menu.getByTestId("account-menu-header")).toContainText(role);
      await expect(menu.getByTestId("account-members")).toHaveText("Members");
      if (state === "invited") await expect(menu.getByTestId("account-invite-inv_sample")).toContainText("Join Northwind");
      await expectAxeClean(page, '[data-slot="menu"]');
      if (state === "failed-sign-out") {
        await page.keyboard.press("Escape");
        await cell.getByTestId("account-menu-trigger").click();
        await page.getByRole("menu").getByTestId("account-sign-out").click();
        const toast = page.locator('[data-slot="toast"]').filter({ hasText: "Couldn't sign out" });
        await expect(toast).toBeVisible();
        await expect(toast.getByRole("button", { name: "Retry" })).toBeVisible();
        await expectNoTells(page, '[data-slot="toast"]');
      } else {
        await page.keyboard.press("Escape");
        await expect(page.getByRole("menu")).toHaveCount(0);
      }
    }
    await expectAxeClean(page, '[data-testid="gallery-shell-account"]');
    await expectNoTells(page, '[data-testid="gallery-shell-account"]');
  });
});
