// Story 7.13: the grouped sidebar (EXPERIENCE.md Shell, component-specs 6). Every one of its twelve items lands on its
// route; only the item whose own page is shown is current. The Inbox count is
// pending suggested changes plus approval requests ("99+" above 99), and Inbox opens its own page (story 8.1). Below
// 1280px the sidebar is icons only, with tooltips on hover and focus and the count as a dot. A real item goes back to
// where its page was left; the current item goes to its page's root. With the legacy 1280px minimum gone, no page or
// tab scrolls sideways at 1024px, with a suggested change under review and an approval request present. Keyboard, axe
// and the tells, on the app and the gallery, where each sidebar is its own landmark.
import AxeBuilder from "@axe-core/playwright";
import { API } from "./addresses.ts";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { e2eProjectToken } from "./project-token.ts";
import { countTells, measureTells } from "./tells.ts";

const test = studioTest();

const PROJECT = `sidebar-${Date.now().toString(36)}`;
const EMPTY_PROJECT = `sidebar-empty-${Date.now().toString(36)}`;
const NAV = '[data-testid="studio-sidebar"]';

const ITEMS = [
  "overview",
  "bricks",
  "data",
  "workflows",
  "inbox",
  "history",
  "deploys",
  "monitor",
  "connections",
  "agents",
  "connected-apps",
  "settings",
] as const;

// Every sidebar state the gallery shows (src/pages/gallery/shell.tsx).
const GALLERY_STATES = ["expanded", "collapsed", "count-0", "count-120", "collapsed-120", "connections", "connected-apps"];

const path = (page: Page) => new URL(page.url()).pathname;
const param = (page: Page, key: string) => new URL(page.url()).searchParams.get(key);

async function signIn(page: Page, url: string) {
  await page.goto(url);
  await expect(page).toHaveURL(/\/sign-in\?redirect=/);
  await page.getByTestId("auth-email-input").fill("alice@example.com");
  await page.getByTestId("auth-password-input").fill("password12345");
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell").or(page.getByTestId("not-found-page"))).toBeVisible({ timeout: 15_000 });
}

let seeded = false;
/** The spec's project in Acme, with a data table and a workflow; and an empty one. */
async function seed(page: Page) {
  if (seeded) return;
  await e2eProjectToken(PROJECT);
  await e2eProjectToken(EMPTY_PROJECT);
  const ops = [
    { opId: "s-1", type: "enable_brick", brickId: "multi-workspace", config: {} },
    { opId: "s-2", type: "enable_brick", brickId: "credit-wallet", config: { creditsPerUnit: 10, minOrderAmount: 100 } },
    { opId: "s-3", type: "enable_brick", brickId: "dynamic-entities", config: {} },
    {
      opId: "s-4",
      type: "add_entity",
      entity: { name: "invoices", workspaceScoped: true, fields: [{ name: "title", type: "text", required: true, maxLength: 160 }] },
    },
    {
      opId: "s-5",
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
  ];
  const res = await page.request.post(`/api/projects/${PROJECT}/ops`, { data: { author: { type: "human", id: "alice" }, summary: "Seed sidebar", ops } });
  expect(res.ok(), await res.text()).toBe(true);
  seeded = true;
}

async function acmeOrg(page: Page): Promise<string> {
  const orgs = ((await (await page.request.get("/api/orgs")).json()) as { orgs: Array<{ id: string; slug?: string }> }).orgs;
  return (orgs.find((o) => o.slug === "acme") ?? orgs[0]!).id;
}

/** The test ids of the sidebar's current items. */
const currentItems = (page: Page) =>
  page.locator(NAV).evaluate((nav) => Array.from(nav.querySelectorAll<HTMLElement>('[aria-current="page"]')).map((el) => el.dataset.testid));

/** An agent's suggested change to the project, through MCP (a pending proposal); returns its id. */
async function propose(page: Page, token: string, n: number): Promise<string> {
  const revision = ((await (await page.request.get(`/api/projects/${PROJECT}`)).json()) as { revision: number }).revision;
  const res = await page.request.post(`${API}/mcp`, {
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    data: {
      jsonrpc: "2.0",
      id: 7130 + n,
      method: "tools/call",
      params: {
        name: "apply_ops",
        arguments: {
          project: PROJECT,
          baseRev: revision,
          mode: "propose",
          summary: `Suggested change ${n}`,
          ops: [{ opId: `s-prop-${n}`, type: "update_node", workflowId: "wf-billing", nodeId: "node-pick", data: { path: `invoice.title${n}` } }],
        },
      },
    },
  });
  expect(res.status()).toBe(200);
  const rpc = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
  expect(rpc.result.isError, rpc.result.content[0]?.text).not.toBe(true);
  return (JSON.parse(rpc.result.content[0]!.text) as { proposalId: string }).proposalId;
}

/** `n` pending approval requests, as the approvals endpoint would list them (stubbed: a real one needs a deploy target). */
function approvals(n: number) {
  const now = Date.now();
  return Array.from({ length: n }, (_, i) => ({
    approvalId: `apr_sidebar_${i}`,
    projectId: PROJECT,
    action: "deploy",
    env: "preview",
    target: null,
    blueprintRev: 1,
    planFingerprint: null,
    status: "pending",
    requestedBy: { tokenId: "tok_sidebar", clientName: "Claude Desktop", userId: null },
    decidedBy: null,
    summary: {},
    createdAt: new Date(now - 60_000).toISOString(),
    decidedAt: null,
    consumedAt: null,
    expiresAt: new Date(now + 3_600_000).toISOString(),
  }));
}

async function stubApprovals(page: Page, n: number) {
  await page.unroute(`**/api/projects/${PROJECT}/approvals*`);
  await page.route(`**/api/projects/${PROJECT}/approvals*`, (route) =>
    route.request().method() === "GET" ? route.fulfill({ json: { approvals: approvals(n) } }) : route.continue(),
  );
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

/** How far the document scrolls sideways (0 or less when it does not). */
const sideScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test.describe("Story 7.13: the grouped sidebar", () => {
  test("every item lands on its route; only the item whose own page is shown is current", async ({ page }) => {
    test.setTimeout(120_000);
    await signIn(page, `/p/${PROJECT}/overview`);
    await seed(page);
    const org = await acmeOrg(page);
    await page.goto(`/p/${PROJECT}/overview`);
    const nav = page.getByRole("navigation", { name: "Studio" });
    await expect(nav).toBeVisible({ timeout: 15_000 });
    await expect(nav).toHaveAttribute("data-collapsed", "false");
    for (const group of ["Build", "Review", "Ship"]) await expect(nav.getByRole("group", { name: group })).toBeVisible();
    // Settings is pinned under the groups, at the bottom of the sidebar
    const settingsBox = (await page.getByTestId("sidebar-item-settings").boundingBox())!;
    const shipBox = (await page.getByTestId("sidebar-group-ship").boundingBox())!;
    expect(settingsBox.y).toBeGreaterThan(shipBox.y + shipBox.height);

    const expected: Record<(typeof ITEMS)[number], { path: RegExp; search?: Record<string, string | null>; current: string | null }> = {
      overview: { path: new RegExp(`^/p/${PROJECT}/overview$`), current: "sidebar-item-overview" },
      bricks: { path: new RegExp(`^/p/${PROJECT}/bricks`), current: "sidebar-item-bricks" },
      data: { path: new RegExp(`^/p/${PROJECT}/data`), current: "sidebar-item-data" },
      workflows: { path: new RegExp(`^/p/${PROJECT}/workflows`), search: { drawer: null }, current: "sidebar-item-workflows" },
      inbox: { path: new RegExp(`^/p/${PROJECT}/inbox$`), current: "sidebar-item-inbox" },
      history: { path: new RegExp(`^/p/${PROJECT}/history`), current: "sidebar-item-history" },
      deploys: { path: new RegExp(`^/p/${PROJECT}/deploys$`), current: "sidebar-item-deploys" },
      monitor: { path: new RegExp(`^/p/${PROJECT}/monitor$`), current: "sidebar-item-monitor" },
      connections: { path: new RegExp(`^/p/${PROJECT}/connections$`), current: "sidebar-item-connections" },
      agents: { path: new RegExp(`^/p/${PROJECT}/agents$`), current: "sidebar-item-agents" },
      "connected-apps": { path: new RegExp(`^/o/${org}/connected$`), current: "sidebar-item-connected-apps" },
      settings: { path: new RegExp(`^/p/${PROJECT}/settings$`), current: "sidebar-item-settings" },
    };
    for (const id of ITEMS) {
      // Connected apps is an org page; come back to the project before the next item.
      if (path(page).startsWith("/o/")) await page.goto(`/p/${PROJECT}/overview`);
      const item = page.getByTestId(`sidebar-item-${id}`);
      await item.click();
      const want = expected[id];
      await expect.poll(() => path(page), { message: id }).toMatch(want.path);
      for (const [key, value] of Object.entries(want.search ?? {})) await expect.poll(() => param(page, key), { message: `${id} ${key}` }).toBe(value);
      await expect.poll(() => currentItems(page), { message: id }).toEqual([want.current]);
    }
    // Story 11.16: the last item, Settings, is its own page now
    await expect(page.getByTestId("view-settings")).toBeVisible();
    // Story 11.6: Monitor opens its own page
    await page.getByTestId("sidebar-item-monitor").click();
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/monitor`);
    await expect(page.getByTestId("view-monitor")).toBeVisible();
  });

  test("the Inbox count: pending changes plus approval requests, 99+ above 99; Inbox opens its page", async ({ page }) => {
    test.setTimeout(120_000);
    await signIn(page, `/p/${EMPTY_PROJECT}/overview`);
    await seed(page);
    // nothing to review: no badge, and Inbox opens its page (story 8.1)
    await page.goto(`/p/${EMPTY_PROJECT}/overview`);
    const emptyInbox = page.getByTestId("sidebar-item-inbox");
    await expect(emptyInbox).toBeVisible({ timeout: 15_000 });
    await expect(emptyInbox).toHaveText("Inbox");
    await emptyInbox.click();
    await expect.poll(() => path(page)).toBe(`/p/${EMPTY_PROJECT}/inbox`);
    expect(param(page, "proposal")).toBeNull();

    // 3 pending suggested changes + 1 approval request
    const token = await e2eProjectToken(PROJECT);
    await propose(page, token, 1);
    await propose(page, token, 2);
    await propose(page, token, 3);
    await stubApprovals(page, 1);
    await page.goto(`/p/${PROJECT}/overview`);
    const inbox = page.getByTestId("sidebar-item-inbox");
    await expect(inbox.locator('[data-slot="count-badge"]')).toHaveText("4 to review", { timeout: 15_000 });
    await expect(inbox).toHaveAccessibleName("Inbox 4 to review");
    // Inbox opens its own page, listing the pending suggested changes and (story 8.5) the approval request, and is the
    // current item there
    await inbox.click();
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/inbox`);
    await expect(page.getByTestId("view-inbox").getByRole("option")).toHaveCount(4, { timeout: 15_000 });
    expect(await currentItems(page)).toEqual(["sidebar-item-inbox"]);

    // 120 to review: 99+
    await stubApprovals(page, 117);
    await page.goto(`/p/${PROJECT}/overview`);
    await expect(page.getByTestId("sidebar-item-inbox").locator('[data-slot="count-badge"]')).toHaveText("99+ to review", { timeout: 15_000 });
    await page.unroute(`**/api/projects/${PROJECT}/approvals*`);
  });

  test("below 1280px the sidebar is icons only, with tooltips on hover and focus and the count as a dot", async ({ page }) => {
    test.setTimeout(120_000);
    await signIn(page, `/p/${PROJECT}/overview`);
    await seed(page);
    await stubApprovals(page, 2);
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.goto(`/p/${PROJECT}/overview`);
    const nav = page.locator(NAV);
    await expect(nav).toHaveAttribute("data-collapsed", "true", { timeout: 15_000 });
    expect(await nav.evaluate((el) => el.getBoundingClientRect().width)).toBe(56);
    // icons only: no visible label text, the group labels hidden, the names kept for assistive technology
    for (const id of ITEMS) {
      const item = page.getByTestId(`sidebar-item-${id}`);
      const label = await item.evaluate((el) => {
        const visible = Array.from(el.querySelectorAll("span")).filter((s) => !s.classList.contains("sr-only") && (s.textContent ?? "").trim() !== "");
        return visible.map((s) => s.textContent);
      });
      expect(label, id).toEqual([]);
    }
    await expect(nav.getByText("Build", { exact: true })).toHaveClass(/sr-only/);
    await expect(page.getByRole("link", { name: "Bricks", exact: true })).toBeVisible();
    // the count is a dot, read with the name
    const inbox = page.getByTestId("sidebar-item-inbox");
    await expect(inbox.locator('[data-slot="nav-count-dot"]')).toBeVisible({ timeout: 15_000 });
    await expect(inbox.locator('[data-slot="count-badge"]')).toHaveCount(0);
    await expect(inbox).toHaveAccessibleName(/^Inbox\s*, \d+ to review$/);
    // a tooltip on hover
    await page.getByTestId("sidebar-item-bricks").hover();
    await expect(page.locator('[data-slot="tooltip"][data-open]')).toHaveText("Bricks");
    await page.mouse.move(600, 400);
    await expect(page.locator('[data-slot="tooltip"][data-open]')).toHaveCount(0);
    // and on keyboard focus
    await page.getByTestId("sidebar-item-data").focus();
    await page.keyboard.press("Tab");
    await expect(page.getByTestId("sidebar-item-workflows")).toBeFocused();
    await expect(page.locator('[data-slot="tooltip"][data-open]')).toHaveText("Workflows");
    await page.getByTestId("sidebar-item-inbox").focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(page.locator('[data-slot="tooltip"][data-open]')).toHaveText(/^Inbox, \d+ to review$/);
    await expectAxeClean(page, NAV);
    await expectNoTells(page, NAV);

    // back to 1280px and up: labels and groups
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(nav).toHaveAttribute("data-collapsed", "false");
    expect(await nav.evaluate((el) => el.getBoundingClientRect().width)).toBe(236);
    await expect(nav.getByText("Build", { exact: true })).not.toHaveClass(/sr-only/);
    await expect(page.getByTestId("sidebar-item-bricks")).toHaveText("Bricks");
    await page.unroute(`**/api/projects/${PROJECT}/approvals*`);
  });

  test("keyboard: Tab reaches every item with a visible focus ring, and Enter follows it", async ({ page }) => {
    test.setTimeout(120_000);
    await signIn(page, `/p/${PROJECT}/overview`);
    await seed(page);
    await page.goto(`/p/${PROJECT}/overview`);
    await expect(page.getByTestId("sidebar-item-overview")).toBeVisible({ timeout: 15_000 });
    // Tab from the account menu (the top bar's last control) walks the sidebar in order
    await page.getByTestId("account-menu-trigger").focus();
    const reached: string[] = [];
    for (let i = 0; i < ITEMS.length; i++) {
      await page.keyboard.press("Tab");
      const focused = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        if (!el) return { id: "", ring: "" };
        const style = getComputedStyle(el);
        return { id: el.dataset.testid ?? "", ring: `${style.outlineStyle} ${style.outlineWidth}` };
      });
      reached.push(focused.id);
      expect(focused.ring, focused.id).not.toMatch(/^none|0px$/);
    }
    expect(reached).toEqual(ITEMS.map((id) => `sidebar-item-${id}`));
    // Enter follows the focused item (Settings, the last; its own page since story 11.16)
    await page.keyboard.press("Enter");
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/settings`);
    await page.getByTestId("sidebar-item-history").focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/history`);
    await expect.poll(() => currentItems(page)).toEqual(["sidebar-item-history"]);
  });

  test("a real item goes back to where its page was left; the current item goes to its page's root", async ({ page }) => {
    test.setTimeout(120_000);
    await signIn(page, `/p/${PROJECT}/overview`);
    await seed(page);
    const start = `/p/${PROJECT}/workflows/wf-billing?step=node-pick`;
    await page.goto(start);
    await expect(page.getByTestId("inspector-node-id")).toHaveText("node-pick", { timeout: 15_000 });
    // the first visit to a page takes its root
    await page.getByTestId("sidebar-item-bricks").click();
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/bricks`);
    await expect(page.getByTestId("view-bricks")).toBeVisible();
    // back to the step that was open, with the inspector on it
    await page.getByTestId("sidebar-item-workflows").click();
    await expect.poll(() => `${path(page)}${new URL(page.url()).search}`).toBe(start);
    await expect(page.getByTestId("inspector-node-id")).toHaveText("node-pick", { timeout: 15_000 });
    await expect.poll(() => currentItems(page)).toEqual(["sidebar-item-workflows"]);
    // the current item goes to its page's root
    await page.getByTestId("sidebar-item-workflows").click();
    await expect.poll(() => `${path(page)}${new URL(page.url()).search}`).toBe(`/p/${PROJECT}/workflows`);
    // a page not visited yet opens at its root: Agents (story 11.13) is its own page
    await page.getByTestId("sidebar-item-bricks").click();
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/bricks`);
    await page.getByTestId("sidebar-item-agents").click();
    await expect.poll(() => `${path(page)}${new URL(page.url()).search}`).toBe(`/p/${PROJECT}/agents`);
  });

  test("at 1024px no page or tab scrolls sideways, with a change under review and an approval request", async ({ page }) => {
    test.setTimeout(240_000);
    await signIn(page, `/p/${PROJECT}/overview`);
    await seed(page);
    const org = await acmeOrg(page);
    const revisions =
      ((await (await page.request.get(`/api/projects/${PROJECT}/revisions`)).json()) as { revisions?: Array<{ revision: number }> }).revisions ?? [];
    const revision = revisions[0]?.revision ?? 1;
    // one pending suggested change, under review on every project page (its review bar shown), and one approval request
    // (the Inbox count): the widest the shell's bars get
    const proposal = await propose(page, await e2eProjectToken(PROJECT), 10);
    await stubApprovals(page, 1);
    await page.setViewportSize({ width: 1024, height: 768 });
    const pages = [
      `/p/${PROJECT}/overview`,
      `/p/${PROJECT}/bricks`,
      `/p/${PROJECT}/bricks/multi-workspace`,
      `/p/${PROJECT}/data/invoices`,
      `/p/${PROJECT}/data/invoices?tab=fields`,
      `/p/${PROJECT}/data/invoices?tab=api`,
      `/p/${PROJECT}/data/wallet-ledger`,
      `/p/${PROJECT}/workflows`,
      `/p/${PROJECT}/workflows/wf-billing?step=node-pick`,
      `/p/${PROJECT}/workflows/wf-billing?drawer=runs`,
      // Story 11.8: the logs drawer is Monitor's Logs tab.
      `/p/${PROJECT}/monitor?tab=logs`,
      `/p/${PROJECT}/connections`,
      `/p/${PROJECT}/history`,
      `/p/${PROJECT}/history/${revision}`,
      `/p/${PROJECT}/inbox`,
      `/p/${PROJECT}/inbox/${proposal}`,
      `/o/${org}/connected`,
    ];
    const urls = pages.map((url) => `${url}${url.includes("?") ? "&" : "?"}proposal=${proposal}`);
    const failures: string[] = [];
    for (const url of urls) {
      await page.goto(url);
      await expect(page.getByTestId("studio-sidebar")).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('[data-testid^="view-"]').first()).toBeVisible({ timeout: 15_000 });
      // the project's pages show the preview strip (story 8.5) and the count; Connected apps is the org's page, outside the project
      if (url.startsWith("/p/")) {
        await expect(page.getByTestId("proposal-preview-strip"), url).toBeVisible({ timeout: 15_000 });
        await expect(page.getByTestId("sidebar-item-inbox"), url).toHaveAccessibleName(/^Inbox\s*, \d+ to review$/);
      }
      await page.waitForTimeout(300);
      const overflow = await sideScroll(page);
      if (overflow > 0) failures.push(`${url}: ${overflow}px`);
      // nor the main area beside the sidebar (wide tables, code and the step palette scroll in their own regions)
      const mainOverflow = await page.getByTestId("main-area").evaluate((el) => el.scrollWidth - el.clientWidth);
      if (mainOverflow > 0) failures.push(`${url} main area: ${mainOverflow}px`);
    }
    // the issues drawer above the pages
    await page.goto(urls[0]!);
    await page.getByTestId("env-chip").click();
    await page.getByTestId("env-menu-readiness").click();
    await expect(page.getByTestId("studio-issues-drawer")).toBeVisible();
    if ((await sideScroll(page)) > 0) failures.push(`issues drawer: ${await sideScroll(page)}px`);
    expect(failures).toEqual([]);
    await expect(page.locator(NAV)).toHaveAttribute("data-collapsed", "true");
    await page.unroute(`**/api/projects/${PROJECT}/approvals*`);
  });

  test("axe and the tells on the sidebar in the app", async ({ page }) => {
    await signIn(page, `/p/${PROJECT}/history`);
    await seed(page);
    await page.goto(`/p/${PROJECT}/history`);
    await expect(page.getByTestId("sidebar-item-history")).toHaveAttribute("aria-current", "page", { timeout: 15_000 });
    await expectAxeClean(page, NAV);
    await expectNoTells(page, NAV);
  });
});

test.describe("Story 7.13: the sidebar in the gallery", () => {
  test("every state renders; axe passes and the tells find nothing", async ({ page }) => {
    await page.goto("/_gallery");
    await expect(page.getByTestId("gallery")).toBeVisible({ timeout: 15_000 });
    for (const state of GALLERY_STATES) await expect(page.getByTestId(`gallery-shell-sidebar-${state}`), state).toBeVisible();
    const cell = (state: string) => page.getByTestId(`gallery-shell-sidebar-${state}`);
    await expect(cell("expanded").getByTestId("sidebar-item-inbox")).toHaveText("Inbox7 to review");
    await expect(cell("count-0").getByTestId("sidebar-item-inbox")).toHaveText("Inbox");
    await expect(cell("count-120").getByTestId("sidebar-item-inbox")).toHaveText("Inbox99+ to review");
    await expect(cell("collapsed").getByTestId("studio-sidebar")).toHaveAttribute("data-collapsed", "true");
    await expect(cell("collapsed").locator('[data-slot="nav-count-dot"]')).toBeVisible();
    await expect(cell("connections").locator('[aria-current="page"]')).toHaveAttribute("data-testid", "sidebar-item-connections");
    await expect(cell("connected-apps").locator('[aria-current="page"]')).toHaveAttribute("data-testid", "sidebar-item-connected-apps");
    for (const state of GALLERY_STATES) await expect(cell(state).locator('[aria-current="page"]'), state).toHaveCount(1);
    // each sidebar is its own landmark: every navigation on the page has a name no other has
    const landmarks = await page.getByRole("navigation").evaluateAll((navs) => navs.map((nav) => nav.getAttribute("aria-label") ?? ""));
    expect(landmarks.length).toBeGreaterThanOrEqual(GALLERY_STATES.length);
    expect(landmarks.filter((name) => name === "")).toEqual([]);
    expect(new Set(landmarks).size, landmarks.join(" | ")).toBe(landmarks.length);
    await expect(page.getByRole("navigation", { name: "Studio (collapsed example)" })).toBeVisible();
    await expectAxeClean(page, '[data-testid="gallery-shell-sidebar"]');
    await expectNoTells(page, '[data-testid="gallery-shell-sidebar"]');
  });
});
