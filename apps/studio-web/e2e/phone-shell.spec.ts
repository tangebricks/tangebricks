// Story 12.1 (AD-12): below 1024px a project URL renders the phone frame (a header, the page area and the bottom tab
// bar: Overview, Inbox, History, Deploys) instead of the desktop shell, over the same routes. Every route without a
// phone page says "Open on desktop". The route-tree guard walks every route at 390px and fails if the canvas, the
// inspector, a state-changing sheet or any action control other than Inbox accept and reject mounts.
import { randomBytes } from "node:crypto";
import { API } from "./addresses.ts";
import { expect, studioTest } from "./studio-test.ts";
import type { APIRequestContext, Cookie, Page } from "@playwright/test";
import { e2eProjectToken } from "./project-token.ts";
import { measureTells } from "./tells.ts";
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
  SHEET_SEARCHES,
  settlePhone,
  walkTabs,
} from "./phone-guard.ts";

const test = studioTest();
// The longest file: its tests may run in different workers. beforeAll then runs for each, so each has its own user and project.
test.describe.configure({ mode: "parallel" });

/** A user of its own, in a fresh org, with one project holding a brick, a table, a workflow and two revisions. */
async function signUpWithProject(request: APIRequestContext): Promise<{ project: string; orgId: string }> {
  const id = `${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
  const email = `phone-${id}@example.com`;
  const password = "phonepassword123";
  expect((await request.post("/api/auth/sign-up/email", { data: { name: "Phone Check", email, password } })).ok()).toBe(true);
  expect((await request.post("/api/auth/sign-in/email", { data: { email, password } })).ok()).toBe(true);
  const org = await request.post("/api/orgs", { data: { name: "Phone Org", slug: `phone-${id}` } });
  expect(org.ok(), await org.text()).toBe(true);
  const orgId = ((await org.json()) as { org: { id: string } }).org.id;
  const project = `phone-${id}`;
  const created = await request.post(`/api/orgs/${encodeURIComponent(orgId)}/projects`, { data: { project } });
  expect(created.ok(), await created.text()).toBe(true);
  const ops = [
    { opId: "p-1", type: "enable_brick", brickId: "multi-workspace", config: {} },
    { opId: "p-2", type: "enable_brick", brickId: "dynamic-entities", config: {} },
    { opId: "p-2b", type: "enable_brick", brickId: "integration-connections", config: {} },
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
  ];
  const res = await request.post(`/api/projects/${project}/ops`, { data: { author: { type: "human", id: "phone" }, summary: "Seed the phone check", ops } });
  expect(res.ok(), await res.text()).toBe(true);
  return { project, orgId };
}

test.describe("phone shell", () => {
  let seeded: { project: string; orgId: string };
  let cookies: Cookie[];
  test.beforeAll(async ({ browser }, testInfo) => {
    const { baseURL, extraHTTPHeaders } = testInfo.project.use;
    const context = await browser.newContext({ baseURL, extraHTTPHeaders });
    try {
      seeded = await signUpWithProject(context.request);
      cookies = (await context.storageState()).cookies;
    } finally {
      await context.close();
    }
  });

  test.beforeEach(async ({ page }) => {
    await page.context().addCookies(cookies);
    await page.setViewportSize(PHONE_VIEWPORT);
  });

  test("at 390px Overview shows the phone header and tab bar; each tab opens its URL marked; Bricks says Open on desktop; 1280px is the desktop shell", async ({
    page,
  }) => {
    const { project } = seeded;
    await page.goto(`/p/${project}/overview`);
    await expect(page.getByTestId("phone-frame")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("phone-header-title")).toHaveText(project);
    await expect(page.getByTestId("phone-tab-bar")).toBeVisible();
    await expect(page.getByTestId("phone-tab-overview")).toHaveAttribute("aria-current", "page");
    await expect(page.getByTestId("studio-shell")).toHaveCount(0);
    await expectTabTargets(page);
    // Stories 12.8 and 12.9: Overview and History have their phone pages, not "Open on desktop".
    await expect(page.getByTestId("phone-overview")).toHaveAttribute("data-state", "content");
    await walkTabs(page, project);
    await page.getByTestId("phone-tab-history").click();
    await expect(page.getByTestId("phone-history")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("phone-open-on-desktop")).toHaveCount(0);

    await page.goto(`/p/${project}/bricks`);
    await expect(page.getByTestId("phone-open-on-desktop")).toHaveAttribute("data-page", "Bricks");
    await expect(page.getByTestId("phone-open-on-desktop-link")).toHaveText(new RegExp(`/p/${project}/bricks$`));
    await expect(page.locator('[data-testid^="phone-tab-"][aria-current="page"]')).toHaveCount(0);

    // The account menu signs out (the shell's own sign-out, end to end).
    await page.getByTestId("phone-account-trigger").click();
    await expect(page.getByTestId("phone-sign-out")).toBeVisible();
    await page.keyboard.press("Escape");

    await expect(page.getByTestId("phone-open-on-desktop").getByRole("heading")).toHaveText("Open on desktop");

    // Widening the window does not swap the frame mid-page; loading the same URL at 1280px is the desktop shell.
    await page.setViewportSize(DESKTOP_VIEWPORT);
    await expect(page.getByTestId("phone-frame")).toBeVisible();
    await page.reload();
    await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("view-bricks")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("phone-frame")).toHaveCount(0);
    await expect(page.getByTestId("desktop-phone-view")).toHaveCount(0);
  });

  // Review of #230 (H1): narrowing a desktop window never unmounts the page, so an unsaved edit is kept; the next
  // navigation applies the phone frame, through the leave guard.
  test("narrowing the window mid-edit keeps the edit; the next navigation applies the phone frame after the leave guard", async ({ page }) => {
    const { project } = seeded;
    await page.setViewportSize(DESKTOP_VIEWPORT);
    await page.goto(`/p/${project}/bricks/integration-connections`);
    const inspector = page.locator("[data-slot=inspector]");
    await expect(inspector).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("inspector-setting-oauthStateTtlSeconds").getByRole("slider").focus();
    await page.keyboard.press("ArrowRight");
    await expect(inspector.locator("footer [role=status]")).toHaveText("1 unsaved field");

    await page.setViewportSize(PHONE_VIEWPORT);
    await expect(page.getByTestId("desktop-phone-view")).toBeVisible();
    await expect(page.getByTestId("studio-shell")).toBeVisible();
    await expect(page.getByTestId("phone-frame")).toHaveCount(0);
    await expect(inspector.locator("footer [role=status]")).toHaveText("1 unsaved field");

    // A search-only URL change (typing a filter writes `?q=`) is not a page change: the frame and the edit stay.
    await page.getByTestId("bricks-search-input").fill("conn");
    await expect(page).toHaveURL(/[?&]q=conn/);
    await expect(page.getByTestId("studio-shell")).toBeVisible();
    await expect(page.getByTestId("phone-frame")).toHaveCount(0);
    await expect(inspector.locator("footer [role=status]")).toHaveText("1 unsaved field");
    // A tab switch adds a history entry (`?tab=catalog`, same path); back and forward over it keep the frame and the edit.
    // (From the keyboard: at this width the open inspector sits over the page's tabs.)
    await page
      .getByTestId("view-bricks")
      .getByRole("tab", { name: /^Catalog/ })
      .focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/[?&]tab=catalog/);
    await expect(page.getByTestId("phone-frame")).toHaveCount(0);
    await page.goBack();
    await expect(page).not.toHaveURL(/[?&]tab=catalog/);
    await expect(page.getByTestId("studio-shell")).toBeVisible();
    await expect(page.getByTestId("phone-frame")).toHaveCount(0);
    await page.goForward();
    await expect(page).toHaveURL(/[?&]tab=catalog/);
    await expect(page.getByTestId("studio-shell")).toBeVisible();
    await expect(page.getByTestId("phone-frame")).toHaveCount(0);
    await expect(inspector.locator("footer [role=status]")).toHaveText("1 unsaved field");

    // "Phone view" is a navigation: the leave guard asks first. Keep editing keeps the edit and the desktop shell.
    await page.getByTestId("desktop-phone-view").click();
    const dialog = page.getByRole("dialog", { name: "Discard changes?" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Keep editing" }).click();
    await expect(inspector.locator("footer [role=status]")).toHaveText("1 unsaved field");
    await expect(page.getByTestId("phone-frame")).toHaveCount(0);
    await page.getByTestId("desktop-phone-view").click();
    await dialog.getByRole("button", { name: "Discard changes" }).click();
    await expect(page).toHaveURL(new RegExp(`/p/${project}/overview$`));
    await expect(page.getByTestId("phone-frame")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("phone-tab-overview")).toHaveAttribute("aria-current", "page");
  });

  test("a narrowed window with nothing unsaved switches at the next navigation, not before", async ({ page }) => {
    const { project } = seeded;
    await page.setViewportSize(DESKTOP_VIEWPORT);
    await page.goto(`/p/${project}/bricks`);
    await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
    await page.setViewportSize(PHONE_VIEWPORT);
    await expect(page.getByTestId("desktop-phone-view")).toBeVisible();
    await expect(page.getByTestId("studio-shell")).toBeVisible();
    await page.getByTestId("sidebar-item-overview").click();
    await expect(page).toHaveURL(new RegExp(`/p/${project}/overview$`));
    await expect(page.getByTestId("phone-frame")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("studio-shell")).toHaveCount(0);
  });

  test("Use desktop view holds across navigation and reload in the session; Phone view goes back", async ({ page }) => {
    const { project } = seeded;
    await page.goto(`/p/${project}/overview`);
    await expect(page.getByTestId("phone-frame")).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("phone-use-desktop").click();
    await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("phone-frame")).toHaveCount(0);
    await page.getByTestId("sidebar-item-history").click();
    await expect(page).toHaveURL(new RegExp(`/p/${project}/history$`));
    await expect(page.getByTestId("studio-shell")).toBeVisible();
    await page.reload();
    await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("phone-frame")).toHaveCount(0);
    await page.getByTestId("desktop-phone-view").click();
    await expect(page).toHaveURL(new RegExp(`/p/${project}/overview$`));
    await expect(page.getByTestId("phone-frame")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("phone-tab-overview")).toHaveAttribute("aria-current", "page");
    await page.reload();
    await expect(page.getByTestId("phone-frame")).toBeVisible({ timeout: 15_000 });

    // A later "Use desktop view" wins over history: back and forward across pages stay on the desktop shell.
    await page.getByTestId("phone-use-desktop").click();
    await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`/p/${project}/history$`));
    await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("phone-frame")).toHaveCount(0);
    await page.goForward();
    await expect(page).toHaveURL(new RegExp(`/p/${project}/overview$`));
    await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("phone-frame")).toHaveCount(0);
  });

  test("an org page shows the org's name and no project tab bar", async ({ page }) => {
    const { orgId } = seeded;
    await page.goto(`/o/${encodeURIComponent(orgId)}/connected`);
    await expect(page.getByTestId("phone-frame")).toHaveAttribute("data-scope", "org", { timeout: 15_000 });
    await expect(page.getByTestId("phone-header-title")).toHaveText("Phone Org");
    await expect(page.getByTestId("phone-tab-bar")).toHaveCount(0);
    await expect(page.locator('[data-testid="phone-frame"] a[href*="/p/"]')).toHaveCount(0);
    await expect(page.getByTestId("phone-open-on-desktop")).toHaveAttribute("data-page", "Connected apps");
  });

  test("route-tree guard: no editing surface mounts on any route at 390px", async ({ page }) => {
    test.setTimeout(600_000);
    const { project, orgId } = seeded;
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
    const walked: string[] = [];
    const walk = async (tab: Page, pattern: string) => {
      // Each route plain, and (project and org pages) with each search param that opens a sheet on the desktop page.
      const searches = pattern.startsWith("/p/") || pattern.startsWith("/o/") ? ["", ...SHEET_SEARCHES] : [""];
      for (const search of searches) {
        const url = `${fillRoute(pattern, params)}${search}`;
        await tab.goto(url);
        // Story 16.8: a person's account and an organization's page are one page for every width, without the frame.
        await expect(
          tab.locator('[data-testid="phone-frame"], [data-testid="not-found-page"], [data-testid="account-page"], [data-testid="organization-page"]').first(),
        ).toBeVisible({ timeout: 15_000 });
        await settlePhone(tab);
        await expectNoEditingSurface(tab, `${pattern} (${url})`);
        // Every page without a phone page names itself ("Open on desktop" never says "This page").
        const fallback = tab.getByTestId("phone-open-on-desktop");
        if ((await fallback.count()) > 0) expect(await fallback.getAttribute("data-page"), url).not.toBe("This page");
      }
      walked.push(pattern);
    };
    // Most of the walk is waiting for each page's network to go quiet, so three tabs share it.
    const queue = routeTreePaths().filter((pattern) => !(pattern in NOT_WALKED));
    const others = [await page.context().newPage(), await page.context().newPage()];
    for (const tab of others) await tab.setViewportSize(PHONE_VIEWPORT);
    await Promise.all(
      [page, ...others].map(async (tab) => {
        for (let pattern = queue.shift(); pattern !== undefined; pattern = queue.shift()) await walk(tab, pattern);
      }),
    );
    // Every project page was walked, and nothing in the tree was skipped without a reason.
    expect(walked).toEqual(
      expect.arrayContaining(["/p/$project/overview", "/p/$project/workflows/$workflowId", "/p/$project/data/$table", "/o/$org/connected"]),
    );
    expect(walked.length + Object.keys(NOT_WALKED).length).toBe(routeTreePaths().length);
  });

  test("every phone screen passes axe, the tells check and the no-horizontal-overflow check", async ({ page }) => {
    test.setTimeout(180_000);
    const { project, orgId } = seeded;
    const screens = [
      `/p/${project}/overview`,
      `/p/${project}/inbox`,
      `/p/${project}/history`,
      `/p/${project}/deploys`,
      `/p/${project}/bricks`,
      `/o/${encodeURIComponent(orgId)}/connected`,
    ];
    for (const url of screens) {
      await page.goto(url);
      await expect(page.getByTestId("phone-frame")).toBeVisible({ timeout: 15_000 });
      await settlePhone(page);
      await expectNoHorizontalOverflow(page, url);
      expect(
        (await measureTells(page)).map((f) => `${f.tell} ${f.signature}`),
        `${url}: tells`,
      ).toEqual([]);
      await expectAxeClean(page, url);
    }
    // The account menu, open.
    await page.goto(`/p/${project}/overview`);
    await page.getByTestId("phone-account-trigger").click();
    await expect(page.getByTestId("phone-sign-out")).toBeVisible();
    await expectAxeClean(page, "account menu");
  });

  test("Sign out from the phone's account menu ends the session", async ({ page }) => {
    await page.goto(`/p/${seeded.project}/overview`);
    await expect(page.getByTestId("phone-frame")).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("phone-account-trigger").click();
    await page.getByTestId("phone-sign-out").click();
    await expect(page).toHaveURL(/\/sign-in/, { timeout: 15_000 });
    await page.goto(`/p/${seeded.project}/overview`);
    await expect(page.getByTestId("auth-screen")).toBeVisible({ timeout: 15_000 });
  });
});

// The project socket and the in-tab Inbox pop-up keep running on the phone: an agent's suggestion made elsewhere raises
// the pop-up in a phone tab, and its Review opens the item's Inbox URL (its phone screen, story 12.4).
test.describe("phone shell: live project", () => {
  const PROJECT = `phone-live-${Date.now().toString(36)}`;

  test("an agent's suggestion raises the Inbox pop-up on the phone", async ({ page }) => {
    test.setTimeout(120_000);
    const token = await e2eProjectToken(PROJECT);
    const seed = await fetch(`${API}/api/projects/${PROJECT}/ops`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        mode: "apply",
        summary: "Seed the phone pop-up project",
        ops: [
          {
            opId: "pp-1",
            type: "add_workflow",
            workflow: {
              id: "wf-phone",
              name: "Phone Flow",
              nodes: [
                { id: "node-trigger", type: "trigger.manual", label: "Manual Trigger", data: {} },
                { id: "node-pick", type: "transform.pick", label: "Pick", data: { path: "title" } },
              ],
              edges: [{ id: "edge-1", source: "node-trigger", target: "node-pick", sourceHandle: "out", targetHandle: "in" }],
            },
          },
        ],
      }),
    });
    expect(seed.ok, await seed.text()).toBe(true);

    await page.setViewportSize(PHONE_VIEWPORT);
    await page.goto(`/p/${PROJECT}/overview`);
    await expect(page.getByTestId("auth-screen")).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("auth-email-input").fill("alice@example.com");
    await page.getByTestId("auth-password-input").fill("password12345");
    const connected = new Promise<void>((resolve) => {
      page.on("websocket", (ws) => {
        if (!ws.url().includes(`/api/projects/${PROJECT}/ws`)) return;
        ws.on("framereceived", ({ payload }) => {
          if (String(payload).includes('"type":"connected"')) resolve();
        });
      });
    });
    // The pop-up's tracker takes the first proposals answer as its baseline (items already waiting raise nothing), so the
    // agent proposes only after that answer: proposing in between would make the suggestion part of the baseline.
    const baseline = page.waitForResponse(
      (r) => new URL(r.url()).pathname === `/api/projects/${PROJECT}/proposals` && r.request().method() === "GET" && r.ok(),
      { timeout: 30_000 },
    );
    await page.getByTestId("auth-submit-button").click();
    await expect(page.getByTestId("phone-frame")).toBeVisible({ timeout: 15_000 });
    await connected;
    await baseline;

    const revision = ((await (await fetch(`${API}/api/projects/${PROJECT}`, { headers: { authorization: `Bearer ${token}` } })).json()) as { revision: number })
      .revision;
    const res = await fetch(`${API}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1201,
        method: "tools/call",
        params: {
          name: "apply_ops",
          arguments: {
            project: PROJECT,
            baseRev: revision,
            mode: "propose",
            summary: "Pick the phone title",
            ops: [{ opId: "pp-2", type: "update_node", workflowId: "wf-phone", nodeId: "node-pick", data: { path: "phone" } }],
          },
        },
      }),
    });
    const rpc = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(rpc.result.isError, rpc.result.content[0]?.text).not.toBe(true);
    const proposalId = (JSON.parse(rpc.result.content[0]!.text) as { proposalId: string }).proposalId;

    const card = page.getByRole("region", { name: "Agent activity" }).locator('[data-slot="inbox-popup"]');
    await expect(card).toHaveCount(1, { timeout: 15_000 });
    await expect(card).toContainText("Pick the phone title");
    await expectNoHorizontalOverflow(page, "Inbox pop-up on the phone");
    await card.getByRole("button", { name: /review/i }).click();
    await expect(page).toHaveURL(new RegExp(`/p/${PROJECT}/inbox/${proposalId}$`));
    await expect(page.getByTestId("phone-tab-inbox")).toHaveAttribute("aria-current", "page");
    // Story 12.4: the item opens as its own phone screen.
    await expect(page.getByTestId("phone-inbox-suggestion")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("phone-inbox-item-title")).toHaveText("Pick the phone title");
  });
});
