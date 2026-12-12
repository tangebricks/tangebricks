// Story 7.14, live: on a deployed Studio (one Worker serving studio-web's build with SPA fallback and the API), Sign out
// in the account menu ends the session on the server (the old session cookie is then refused by the API) and lands on
// /sign-in with no redirect; Back shows no project data; a deep link opened while signed out goes to
// /sign-in?redirect=<it>, and signing in there lands on it. Runs only when STUDIO_LIVE_URL is set:
//
//   STUDIO_LIVE_URL=<url> npx playwright test --project live apps/studio-web/e2e-live/account.live.spec.ts
//
// Set STUDIO_LIVE_ACCOUNT_RESULT to a file path to have the run's observations written there as JSON (the host is not
// in it). The production build has no store hook, so every check reads the URL, the page and the API, as a visitor would.
//
// A session check the server fails (a 5xx; studio-api has known intermittent ones) shows "Studio couldn't reach the
// server" with Retry, not the sign-in page (story 7.14 review). This spec clicks Retry when it sees that, as a visitor
// would, and counts the times in the result; it never reads that state as signed out.
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, request, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { newProject } from "../e2e/shell-helpers.ts";
import { retryWhenUnreachable, waitForUrl } from "./session-retry.ts";

const liveUrl = process.env.STUDIO_LIVE_URL;

test.skip(!liveUrl, "STUDIO_LIVE_URL is not set");
// The local suite's Origin header is the local dev server's; the live host must see the browser's own.
test.use({ baseURL: liveUrl, extraHTTPHeaders: {} });

const path = (page: Page) => new URL(page.url()).pathname;
const pathAndSearch = (page: Page) => `${new URL(page.url()).pathname}${new URL(page.url()).search}`;
const PROJECT_DATA = '[data-testid="studio-shell"], [data-testid^="view-"], [data-testid="inspector-node-id"], [data-testid="project-switcher"]';

interface Row {
  row: string;
  result: string;
}

/** /api/auth/me with exactly these cookies, from outside the browser. */
async function meWith(cookie: string): Promise<number> {
  const api = await request.newContext({ baseURL: liveUrl, extraHTTPHeaders: { cookie } });
  const res = await api.get("/api/auth/me");
  const status = res.status();
  await api.dispose();
  return status;
}

test("the account menu and sign-out on the deployed Studio", async ({ page }) => {
  test.setTimeout(300_000);
  const suffix = randomBytes(4).toString("hex");
  const project = `account-${suffix}`;
  const email = `account-${suffix}@example.com`;
  const password = `pw-${randomBytes(12).toString("hex")}`;
  const origin = new URL(liveUrl!).origin;
  const rows: Row[] = [];
  const record = (row: string, result: string) => rows.push({ row, result });
  const retries = retryWhenUnreachable(page);
  let seen500 = 0;
  page.on("response", (res) => {
    if (res.url().endsWith("/api/auth/me") && res.status() >= 500) seen500 += 1;
  });

  // Sign up and create a project with a workflow, so there is a deep link to come back to.
  await page.goto(`/?newProject=${project}`);
  await waitForUrl(page, (p) => path(p), "/sign-in");
  await page.getByTestId("auth-tab-signup").click();
  await page.getByTestId("auth-name-input").fill("Account Live");
  await page.getByTestId("auth-email-input").fill(email);
  await page.getByTestId("auth-password-input").fill(password);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 30_000 });
  await newProject(page);
  await waitForUrl(page, (p) => path(p), `/p/${project}/overview`);
  const seed = await page.request.post(`/api/projects/${project}/ops`, {
    headers: { origin },
    data: {
      author: { type: "human", id: "account" },
      summary: "Seed account",
      ops: [
        {
          opId: "s-1",
          type: "add_workflow",
          workflow: {
            id: "wf-billing",
            name: "Invoice Billing Flow",
            nodes: [
              { id: "node-trigger", type: "trigger.manual", label: "Manual Trigger", data: {} },
              { id: "node-pick", type: "transform.pick", label: "Pick Invoice Title", data: { path: "title" } },
            ],
            edges: [{ id: "edge-1", source: "node-trigger", target: "node-pick", sourceHandle: "out", targetHandle: "in" }],
          },
        },
      ],
    },
  });
  expect(seed.ok(), await seed.text()).toBe(true);
  const deepLink = `/p/${project}/workflows/wf-billing?step=node-pick`;

  // The account menu: who is signed in, Switch org, Members (off, with why), Sign out; axe on the open menu.
  await page.goto(`/p/${project}/overview`);
  await expect(page.getByTestId("view-overview")).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("sidebar-item-bricks").click();
  await waitForUrl(page, (p) => path(p), `/p/${project}/bricks`);
  const trigger = page.getByTestId("account-menu-trigger");
  await expect(trigger).toHaveAccessibleName("Account: Account Live");
  await trigger.click();
  const menu = page.getByRole("menu");
  await expect(menu.getByTestId("account-menu-header")).toContainText(email);
  await expect(menu.getByTestId("account-menu-header")).toContainText(/Owner in /);
  await expect(menu.getByRole("group", { name: "Switch org" })).toBeVisible();
  await expect(menu.getByTestId("account-members")).toHaveAttribute("aria-disabled", "true");
  await expect(menu.getByTestId("account-members")).toContainText("Members and roles arrive with Settings");
  const axe = await new AxeBuilder({ page }).include('[data-slot="menu"]').withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
  record(
    "account menu",
    'trigger "Account: <name>"; header name, <email>, "Owner in <org>"; Switch org; Members disabled: "Members and roles arrive with Settings"; Sign out; axe 0 violations',
  );

  // Sign out: the server ends the session, the page is /sign-in with no redirect.
  const oldCookie = (await page.context().cookies()).map((c) => `${c.name}=${c.value}`).join("; ");
  expect(await meWith(oldCookie)).toBe(200);
  await menu.getByTestId("account-sign-out").click();
  await waitForUrl(page, (p) => pathAndSearch(p), "/sign-in");
  await expect(page.getByTestId("auth-screen")).toBeVisible();
  record("sign out", "/p/<project>/bricks -> Sign out -> /sign-in (no redirect param), sign-in form shown");
  const after = await meWith(oldCookie);
  expect(after).toBe(401);
  expect((await page.request.get("/api/auth/me")).status()).toBe(401);
  record("old session cookie", `/api/auth/me with the cookie from before sign-out: 200 before, ${after} after`);

  // Back: the page before sign-out sends the visitor to sign in; no project data appears on the way.
  await page.evaluate((selector) => {
    (window as unknown as { __shown?: boolean }).__shown = false;
    new MutationObserver(() => {
      if (document.querySelector(selector)) (window as unknown as { __shown?: boolean }).__shown = true;
    }).observe(document.documentElement, { childList: true, subtree: true });
  }, PROJECT_DATA);
  await page.goBack();
  await waitForUrl(page, (p) => pathAndSearch(p), `/sign-in?redirect=${encodeURIComponent(`/p/${project}/overview`)}`);
  await expect(page.getByTestId("auth-screen")).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __shown?: boolean }).__shown)).toBe(false);
  record("Back after sign-out", "Back -> /p/<project>/overview -> /sign-in?redirect=/p/<project>/overview; no project data rendered");

  // A deep link while signed out: sign in there, land on it.
  await page.goto(deepLink);
  await waitForUrl(page, (p) => pathAndSearch(p), `/sign-in?redirect=${encodeURIComponent(deepLink)}`);
  await page.getByTestId("auth-email-input").fill(email);
  await page.getByTestId("auth-password-input").fill(password);
  await page.getByTestId("auth-submit-button").click();
  await waitForUrl(page, (p) => pathAndSearch(p), deepLink);
  await expect(page.getByTestId("inspector-node-id")).toHaveText("node-pick", { timeout: 30_000 });
  record("deep link signed out", "/p/<project>/workflows/wf-billing?step=node-pick -> /sign-in?redirect=<that> -> sign in -> same URL, inspector on node-pick");

  // An unsafe redirect is dropped: sign out again, sign in from /sign-in?redirect=//evil.example, stay on Studio.
  await page.getByTestId("account-menu-trigger").click();
  await page.getByRole("menu").getByTestId("account-sign-out").click();
  await waitForUrl(page, (p) => pathAndSearch(p), "/sign-in");
  await page.goto(`/sign-in?redirect=${encodeURIComponent("//evil.example/p/x")}`);
  await page.getByTestId("auth-email-input").fill(email);
  await page.getByTestId("auth-password-input").fill(password);
  await page.getByTestId("auth-submit-button").click();
  await waitForUrl(page, (p) => path(p).startsWith("/p/"), true);
  expect(new URL(page.url()).origin).toBe(origin);
  record("unsafe redirect", "/sign-in?redirect=//evil.example/p/x -> sign in -> / -> /p/<project>/overview on Studio's own origin");

  record(
    "session check unreachable",
    `/api/auth/me answered 5xx ${seen500} time(s) in this run; "Studio couldn't reach the server" Retry clicked ${retries()} time(s) by the handler; never read as signed out`,
  );
  const resultPath = process.env.STUDIO_LIVE_ACCOUNT_RESULT;
  if (resultPath) writeFileSync(resultPath, `${JSON.stringify({ story: "7.14", passed: true, rows }, null, 2)}\n`);
});
