// Story 7.13, live: on a deployed Studio (one Worker serving studio-web's build with SPA fallback and the API), every
// sidebar item lands on its own route with only the right item current, the Inbox
// count shows the agent's pending suggested changes and Inbox opens its page (story 8.1), a real item goes back to where its page
// was left (the current item to its page's root), the sidebar is icons only at 1200px, and no page or tab scrolls
// sideways at 1024px with a suggested change under review. Runs only when STUDIO_LIVE_URL is set:
//
//   STUDIO_LIVE_URL=<url> npx playwright test --project live apps/studio-web/e2e-live/sidebar.live.spec.ts
//
// Set STUDIO_LIVE_SIDEBAR_RESULT to a file path to have the run's observations written there as JSON (the host is not in
// it). The production build has no store hook, so every check reads the URL and the page, as a visitor would. The
// gallery is dev-only, so the sidebar's gallery states run against the local dev build (e2e/sidebar.spec.ts).
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { newProject } from "../e2e/shell-helpers.ts";
import { retrying, retryWhenUnreachable } from "./session-retry.ts";

const liveUrl = process.env.STUDIO_LIVE_URL;

test.skip(!liveUrl, "STUDIO_LIVE_URL is not set");
// The local suite's Origin header is the local dev server's; the live host must see the browser's own.
test.use({ baseURL: liveUrl, extraHTTPHeaders: {} });
// A session check the server fails shows Retry (story 7.14 review); click it, as a visitor would.
test.beforeEach(({ page }) => {
  retryWhenUnreachable(page);
});

const NAV = '[data-testid="studio-sidebar"]';
const ITEMS = ["overview", "bricks", "data", "workflows", "inbox", "history", "deploys", "monitor", "connections", "agents", "connected-apps", "settings"];

const path = (page: Page) => new URL(page.url()).pathname;
const param = (page: Page, key: string) => new URL(page.url()).searchParams.get(key);
const currentItems = (page: Page) =>
  page.locator(NAV).evaluate((nav) => Array.from(nav.querySelectorAll<HTMLElement>('[aria-current="page"]')).map((el) => el.dataset.testid));

interface Row {
  row: string;
  result: string;
}

test("the grouped sidebar on the deployed Studio", async ({ page }) => {
  test.setTimeout(300_000);
  const suffix = randomBytes(4).toString("hex");
  const project = `sidebar-${suffix}`;
  const origin = new URL(liveUrl!).origin;
  const rows: Row[] = [];
  const record = (row: string, result: string) => rows.push({ row, result });

  // Sign up and create a project with a data table and a workflow.
  await page.goto(`/?newProject=${project}`);
  await expect(page).toHaveURL(/\/sign-in\?redirect=/, { timeout: 30_000 });
  await page.getByTestId("auth-tab-signup").click();
  await page.getByTestId("auth-name-input").fill("Sidebar");
  await page.getByTestId("auth-email-input").fill(`sidebar-${suffix}@example.com`);
  await page.getByTestId("auth-password-input").fill(`pw-${randomBytes(12).toString("hex")}`);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 30_000 });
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
      author: { type: "human", id: "sidebar" },
      summary: "Seed sidebar",
      ops: [
        { opId: "s-1", type: "enable_brick", brickId: "multi-workspace", config: {} },
        { opId: "s-2", type: "enable_brick", brickId: "dynamic-entities", config: {} },
        { opId: "s-3", type: "enable_brick", brickId: "credit-wallet", config: { creditsPerUnit: 10, minOrderAmount: 100 } },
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
      ],
    },
  });
  expect(seed.ok(), await seed.text()).toBe(true);
  const orgs = ((await (await page.request.get("/api/orgs")).json()) as { orgs: Array<{ id: string }> }).orgs;
  const org = orgs[0]!.id;

  // The sidebar: a nav landmark, three labelled groups, Settings pinned; nothing to review yet.
  await page.goto(`/p/${project}/overview`);
  const nav = page.getByRole("navigation", { name: "Studio" });
  await expect(nav).toBeVisible({ timeout: 30_000 });
  await expect(nav).toHaveAttribute("data-collapsed", "false");
  for (const group of ["Build", "Review", "Ship"]) await expect(nav.getByRole("group", { name: group })).toBeVisible();
  await expect(page.getByTestId("sidebar-item-inbox")).toHaveText("Inbox");
  const width = await nav.evaluate((el) => el.getBoundingClientRect().width);
  expect(width).toBe(236);
  record("sidebar at 1440px", `nav "Studio", 236px; Build, Review, Ship + Settings pinned; Inbox with no count`);

  // Follow every item: its route, and which item is current.
  const routes: Record<string, { path: string; search?: Record<string, string | null>; current: string }> = {
    overview: { path: `/p/${project}/overview`, current: "overview" },
    bricks: { path: `/p/${project}/bricks`, current: "bricks" },
    data: { path: `/p/${project}/data`, current: "data" },
    workflows: { path: `/p/${project}/workflows`, search: { drawer: null }, current: "workflows" },
    inbox: { path: `/p/${project}/inbox`, current: "inbox" },
    history: { path: `/p/${project}/history`, current: "history" },
    deploys: { path: `/p/${project}/deploys`, current: "deploys" },
    monitor: { path: `/p/${project}/monitor`, current: "monitor" },
    connections: { path: `/p/${project}/connections`, current: "connections" },
    agents: { path: `/p/${project}/overview`, current: "overview" },
    "connected-apps": { path: `/o/${org}/connected`, current: "connected-apps" },
    settings: { path: `/p/${project}/connections`, current: "connections" },
  };
  const landed: string[] = [];
  for (const id of ITEMS) {
    if (path(page).startsWith("/o/")) await page.goto(`/p/${project}/overview`);
    await page.getByTestId(`sidebar-item-${id}`).click();
    const want = routes[id]!;
    // a page may select its first object (the data page its first table), so the path starts with the page's
    await expect
      .poll(
        retrying(page, () => path(page).startsWith(want.path)),
        { message: id, timeout: 30_000 },
      )
      .toBe(true);
    for (const [key, value] of Object.entries(want.search ?? {}))
      await expect
        .poll(
          retrying(page, () => param(page, key)),
          { message: `${id} ${key}` },
        )
        .toBe(value);
    await expect
      .poll(
        retrying(page, () => currentItems(page)),
        { message: id, timeout: 30_000 },
      )
      .toEqual([`sidebar-item-${want.current}`]);
    const search = new URL(page.url()).search;
    landed.push(`${id} -> ${path(page).replace(project, "<project>").replace(org, "<org>")}${search} (current: ${want.current})`);
  }
  record("follow every item", landed.join("; "));

  // The Inbox count: two suggested changes from an agent; Inbox opens its page (story 8.1), listing both.
  const issued = await page.request.post(`/api/orgs/${org}/mcp-tokens`, {
    headers: { origin },
    data: { clientName: "Claude Desktop", projectId: project, scopes: ["read", "edit"] },
  });
  expect(issued.status(), await issued.text()).toBe(201);
  const token = ((await issued.json()) as { token: string }).token;
  const proposalIds: string[] = [];
  for (const n of [1, 2]) {
    const revision = ((await (await page.request.get(`/api/projects/${project}`)).json()) as { revision: number }).revision;
    const res = await page.request.post("/mcp", {
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-mcp-client-id": "agent:claude-code",
        "x-mcp-client-name": "Claude Desktop",
      },
      data: {
        jsonrpc: "2.0",
        id: 7130 + n,
        method: "tools/call",
        params: {
          name: "apply_ops",
          arguments: {
            project,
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
    proposalIds.push((JSON.parse(rpc.result.content[0]!.text) as { proposalId: string }).proposalId);
  }
  await page.goto(`/p/${project}/overview`);
  const inbox = page.getByTestId("sidebar-item-inbox");
  await expect(inbox.locator('[data-slot="count-badge"]')).toHaveText("2 to review", { timeout: 30_000 });
  await inbox.click();
  await expect.poll(retrying(page, () => path(page))).toBe(`/p/${project}/inbox`);
  await expect(page.getByTestId("view-inbox").getByRole("option")).toHaveCount(2, { timeout: 30_000 });
  expect(await currentItems(page)).toEqual(["sidebar-item-inbox"]);
  record("Inbox count", '2 pending suggested changes -> badge "2"; Inbox -> /p/<project>/inbox listing both, Inbox current');

  // Axe and nothing current but the page's own item, on the Inbox.
  const axe = await new AxeBuilder({ page }).include(NAV).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
  record("axe", "sidebar: 0 violations");

  // A real item goes back to where its page was left; the current item goes to its page's root.
  const start = `/p/${project}/workflows/wf-billing?step=node-pick`;
  await page.goto(start);
  await expect(page.getByTestId("inspector-node-id")).toHaveText("node-pick", { timeout: 30_000 });
  await page.getByTestId("sidebar-item-bricks").click();
  await expect
    .poll(
      retrying(page, () => path(page)),
      { timeout: 30_000 },
    )
    .toBe(`/p/${project}/bricks`);
  await page.getByTestId("sidebar-item-workflows").click();
  await expect
    .poll(
      retrying(page, () => `${path(page)}${new URL(page.url()).search}`),
      { timeout: 30_000 },
    )
    .toBe(start);
  await expect(page.getByTestId("inspector-node-id")).toHaveText("node-pick", { timeout: 30_000 });
  await page.getByTestId("sidebar-item-workflows").click();
  await expect
    .poll(
      retrying(page, () => `${path(page)}${new URL(page.url()).search}`),
      { timeout: 30_000 },
    )
    .toBe(`/p/${project}/workflows`);
  record(
    "remembered place",
    "/p/<project>/workflows/wf-billing?step=node-pick -> Bricks -> Workflows: back at the same URL, inspector on node-pick; Workflows again -> /p/<project>/workflows",
  );

  // 1200px: icons only, a tooltip on hover, the count as a dot.
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto(`/p/${project}/overview`);
  await expect(nav).toHaveAttribute("data-collapsed", "true", { timeout: 30_000 });
  expect(await nav.evaluate((el) => el.getBoundingClientRect().width)).toBe(56);
  const visibleLabels = await nav.evaluate(
    (el) =>
      Array.from(el.querySelectorAll<HTMLElement>("a span")).filter((s) => !s.classList.contains("sr-only") && (s.textContent ?? "").trim() !== "").length,
  );
  expect(visibleLabels).toBe(0);
  await expect(inbox.locator('[data-slot="nav-count-dot"]')).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("sidebar-item-bricks").hover();
  await expect(page.locator('[data-slot="tooltip"][data-open]')).toHaveText("Bricks");
  record("1200px", 'icons only (56px, no visible labels); tooltip "Bricks" on hover; Inbox count as a dot');

  // 1024px: no page or tab scrolls sideways, the document nor the main area, with the oldest suggested change under
  // review on every project page (its review bar shown) and the Inbox count present.
  await page.setViewportSize({ width: 1024, height: 768 });
  const pages = [
    `/p/${project}/overview`,
    `/p/${project}/bricks`,
    `/p/${project}/bricks/multi-workspace`,
    `/p/${project}/data/invoices`,
    `/p/${project}/data/invoices?tab=fields`,
    `/p/${project}/data/wallet-ledger`,
    `/p/${project}/workflows/wf-billing`,
    `/p/${project}/workflows/wf-billing?drawer=runs`,
    // Story 11.8: the logs drawer is Monitor's Logs tab.
    `/p/${project}/monitor?tab=logs`,
    `/p/${project}/connections`,
    `/p/${project}/history`,
    `/o/${org}/connected`,
  ];
  const urls = pages.map((url) => (url.startsWith("/p/") ? `${url}${url.includes("?") ? "&" : "?"}proposal=${proposalIds[0]!}` : url));
  const measured: string[] = [];
  for (const url of urls) {
    await page.goto(url);
    const shown = url.replace(project, "<project>").replace(org, "<org>").replace(proposalIds[0]!, "<proposal>");
    await expect(page.locator('[data-testid^="view-"]').first(), shown).toBeVisible({ timeout: 30_000 });
    if (url.startsWith("/p/")) await expect(page.getByTestId("proposal-review-bar"), shown).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(500);
    const doc = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    const main = await page.getByTestId("main-area").evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(doc, shown).toBeLessThanOrEqual(0);
    expect(main, shown).toBeLessThanOrEqual(0);
    measured.push(`${shown}: document ${Math.max(0, doc)}px, main ${Math.max(0, main)}px`);
  }
  record("1024px, no sideways scroll", measured.join("; "));

  const resultPath = process.env.STUDIO_LIVE_SIDEBAR_RESULT;
  if (resultPath) writeFileSync(resultPath, `${JSON.stringify({ story: "7.13", passed: true, rows }, null, 2)}\n`);
});
