// Story 12.1, live: on a deployed Studio (one Worker serving studio-web's build with SPA fallback and the API), at 390px
// /p/$project/overview shows the phone header and the bottom tab bar, each tab opens its URL with the tab marked,
// /p/$project/bricks says "Open on desktop", the same URL at 1280px is the desktop shell, and axe, the tells check and a
// no-horizontal-overflow check pass on every phone screen; the route-tree guard walks every route at 390px. Runs only
// when STUDIO_LIVE_URL is set:
//
//   STUDIO_LIVE_URL=<url> npx playwright test --project live apps/studio-web/e2e-live/phone-shell.live.spec.ts
//
// Set STUDIO_LIVE_PHONE_RESULT to a file path to have the run's observations written there as JSON (the host is not in it).
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import {
  DESKTOP_VIEWPORT,
  NOT_WALKED,
  PHONE_VIEWPORT,
  expectAxeClean,
  expectNoEditingSurface,
  expectNoHorizontalOverflow,
  expectTabTargets,
  fillRoute,
  routeTreePaths,
  settlePhone,
  walkTabs,
} from "../e2e/phone-guard.ts";
import { newProject } from "../e2e/shell-helpers.ts";
import { measureTells } from "../e2e/tells.ts";
import { retrying, retryWhenUnreachable } from "./session-retry.ts";

const liveUrl = process.env.STUDIO_LIVE_URL;

test.skip(!liveUrl, "STUDIO_LIVE_URL is not set");
test.use({ baseURL: liveUrl, extraHTTPHeaders: {} });
test.beforeEach(({ page }) => {
  retryWhenUnreachable(page);
});

const path = (page: Page) => new URL(page.url()).pathname;

test("the phone shell on the deployed Studio", async ({ page }) => {
  test.setTimeout(1_100_000);
  const suffix = randomBytes(4).toString("hex");
  const project = `phone-${suffix}`;
  const origin = new URL(liveUrl!).origin;
  const rows: Array<{ row: string; result: string }> = [];
  const started = Date.now();
  const out = process.env.STUDIO_LIVE_PHONE_RESULT;
  // Each row is written as it lands (with its elapsed seconds), so a run cut short still shows how far it got.
  const record = (row: string, result: string) => {
    rows.push({ row, result });
    console.log(`[${Math.round((Date.now() - started) / 1000)}s] ${row}: ${result}`);
    if (out) writeFileSync(out, `${JSON.stringify({ project: "phone-<suffix>", complete: false, rows }, null, 2)}\n`);
  };

  // Sign up and create a project on a computer-sized window (creating one is desktop work), with a table and a workflow.
  await page.setViewportSize(DESKTOP_VIEWPORT);
  await page.goto(`/?newProject=${project}`);
  await expect(page).toHaveURL(/\/sign-in\?redirect=/, { timeout: 30_000 });
  await page.getByTestId("auth-tab-signup").click();
  await page.getByTestId("auth-name-input").fill("Phone");
  await page.getByTestId("auth-email-input").fill(`phone-${suffix}@example.com`);
  await page.getByTestId("auth-password-input").fill(`pw-${randomBytes(12).toString("hex")}`);
  await page.getByTestId("auth-submit-button").click();
  // A fresh Worker's first sign-up can take a while (live attempt 3 waited over 30s on "Authenticating…").
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 90_000 });
  await newProject(page);
  await expect
    .poll(
      retrying(page, () => path(page)),
      { timeout: 30_000 },
    )
    .toBe(`/p/${project}/overview`);
  const seed = await page.request.post(`/api/projects/${project}/ops`, {
    headers: { origin },
    data: {
      author: { type: "human", id: "phone" },
      summary: "Seed the phone check",
      ops: [
        { opId: "p-1", type: "enable_brick", brickId: "multi-workspace", config: {} },
        { opId: "p-2", type: "enable_brick", brickId: "dynamic-entities", config: {} },
        {
          opId: "p-3",
          type: "add_entity",
          entity: { name: "invoices", workspaceScoped: true, fields: [{ name: "title", type: "text", required: true, maxLength: 160 }] },
        },
        {
          opId: "p-4",
          type: "add_workflow",
          workflow: {
            id: "wf-billing",
            name: "Invoice Billing Flow",
            nodes: [{ id: "node-trigger", type: "trigger.manual", label: "Manual Trigger", data: {} }],
            edges: [],
          },
        },
      ],
    },
  });
  expect(seed.ok(), await seed.text()).toBe(true);
  const orgs = (await (await page.request.get("/api/orgs")).json()) as { orgs: Array<{ id: string }> };
  const orgId = orgs.orgs[0]!.id;

  // 390px: Overview shows the phone header and the tab bar; each tab opens its URL, marked.
  await page.setViewportSize(PHONE_VIEWPORT);
  await page.goto(`/p/${project}/overview`);
  await expect(page.getByTestId("phone-frame")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("phone-header")).toBeVisible();
  await expect(page.getByTestId("phone-header-title")).toHaveText(project);
  await expect(page.getByTestId("phone-tab-overview")).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId("studio-shell")).toHaveCount(0);
  record("390px /p/$project/overview", "phone header, tab bar (Overview current), no desktop shell");
  await expectTabTargets(page);
  record("tab targets", "each of the four tabs at least 24x24px");
  await walkTabs(page, project);
  record("tabs", "Overview, Inbox, History, Deploys each open /p/$project/<tab> with that tab alone marked current");

  // Bricks: Open on desktop, with its link; 1280px: the desktop shell on the same URL.
  await page.goto(`/p/${project}/bricks`);
  await expect(page.getByTestId("phone-open-on-desktop")).toHaveAttribute("data-page", "Bricks", { timeout: 30_000 });
  await expect(page.getByTestId("phone-open-on-desktop-link")).toHaveText(new RegExp(`/p/${project}/bricks$`));
  record("390px /p/$project/bricks", "Open on desktop, with the page's link and no action");
  // Widening the window does not swap the frame mid-page (review of #230, H1); loading the same URL at 1280px does.
  await page.setViewportSize(DESKTOP_VIEWPORT);
  await expect(page.getByTestId("phone-frame")).toBeVisible();
  await page.reload();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("view-bricks")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("phone-frame")).toHaveCount(0);
  record("1280px /p/$project/bricks", "desktop shell with the Bricks page");

  // Every phone screen: no horizontal overflow, no tells, axe clean.
  await page.setViewportSize(PHONE_VIEWPORT);
  const screens = ["overview", "inbox", "history", "deploys", "bricks"].map((p) => `/p/${project}/${p}`).concat(`/o/${encodeURIComponent(orgId)}/connected`);
  for (const url of screens) {
    await page.goto(url);
    await expect(page.getByTestId("phone-frame")).toBeVisible({ timeout: 30_000 });
    await settlePhone(page);
    await expectNoHorizontalOverflow(page, url);
    expect(
      (await measureTells(page)).map((f) => `${f.tell} ${f.signature}`),
      `${url}: tells`,
    ).toEqual([]);
    await expectAxeClean(page, url);
  }
  record("phone screens", `${screens.length} screens: no horizontal overflow, no tells, axe (WCAG 2.1 AA) no critical or serious violation`);

  // The route-tree guard at 390px.
  const params = {
    project,
    org: orgId,
    brickId: "dynamic-entities",
    table: "invoices",
    workflowId: "wf-billing",
    revision: "1",
    itemId: "prop_phone_guard",
    "*": "no-such-page",
  };
  let walked = 0;
  for (const pattern of routeTreePaths()) {
    if (pattern in NOT_WALKED) continue;
    await page.goto(fillRoute(pattern, params));
    await expect(page.locator('[data-testid="phone-frame"], [data-testid="not-found-page"]').first()).toBeVisible({ timeout: 30_000 });
    await settlePhone(page, 3_000);
    await expectNoEditingSurface(page, pattern);
    walked += 1;
    console.log(`[${Math.round((Date.now() - started) / 1000)}s] guard ${pattern}: clean`);
  }
  expect(walked + Object.keys(NOT_WALKED).length).toBe(routeTreePaths().length);
  record(
    "route-tree guard",
    `${walked} routes at 390px: no canvas, inspector, sheet, dialog or action control (${Object.keys(NOT_WALKED).join(", ")} not walked)`,
  );

  // Sign out from the phone's account menu.
  await page.goto(`/p/${project}/overview`);
  await expect(page.getByTestId("phone-frame")).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("phone-account-trigger").click();
  await page.getByTestId("phone-sign-out").click();
  await expect(page).toHaveURL(/\/sign-in/, { timeout: 30_000 });
  record("sign out", "the phone account menu's Sign out lands on /sign-in");

  if (out) writeFileSync(out, `${JSON.stringify({ project: "phone-<suffix>", complete: true, rows }, null, 2)}\n`);
});
