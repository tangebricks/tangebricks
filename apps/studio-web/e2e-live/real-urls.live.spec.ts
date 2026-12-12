// Story 7.8, live: on a deployed Studio (one Worker serving studio-web's build with SPA fallback and the API), every
// page, selection, tab and filter has a URL the host answers: deep links, reload, back/forward, `?proposal=`, the
// redirect of old `?nav=` links and not-found. Runs only when STUDIO_LIVE_URL is set:
//
//   STUDIO_LIVE_URL=<url> npx playwright test --project live apps/studio-web/e2e-live/real-urls.live.spec.ts
//
// Set STUDIO_LIVE_REAL_URLS_RESULT to a file path to have the run's observations written there as JSON (the host is not in it).
// The production build has no store hook, so every check reads the URL and the page, as a visitor would.
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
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

const path = (page: Page) => new URL(page.url()).pathname;
const param = (page: Page, key: string) => new URL(page.url()).searchParams.get(key);

interface Row {
  row: string;
  url: string;
  result: string;
}

test("every page, selection, tab and filter has a URL on the deployed Studio", async ({ page, browser }) => {
  test.setTimeout(300_000);
  const suffix = randomBytes(4).toString("hex");
  const project = `urls-${suffix}`;
  const email = `urls-${suffix}@example.com`;
  const password = `pw-${randomBytes(12).toString("hex")}`;
  const origin = new URL(liveUrl!).origin;
  const rows: Row[] = [];
  const record = (row: string, url: string, result: string) => rows.push({ row, url, result });

  // Sign up through a deep link (the sign-in page brings the visitor back), then create the project.
  await page.goto(`/?newProject=${project}`);
  await expect(page).toHaveURL(/\/sign-in\?redirect=/, { timeout: 30_000 });
  await page.getByTestId("auth-tab-signup").click();
  await page.getByTestId("auth-name-input").fill("Real URLs");
  await page.getByTestId("auth-email-input").fill(email);
  await page.getByTestId("auth-password-input").fill(password);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 30_000 });
  await newProject(page);
  await expect
    .poll(
      retrying(page, () => path(page)),
      { timeout: 30_000 },
    )
    .toBe(`/p/${project}/overview`);

  // A data table and a workflow to select.
  const seed = await page.request.post(`/api/projects/${project}/ops`, {
    headers: { origin },
    data: {
      author: { type: "human", id: "real-urls" },
      summary: "Seed real-urls",
      ops: [
        { opId: "u-1", type: "enable_brick", brickId: "multi-workspace", config: {} },
        { opId: "u-2", type: "enable_brick", brickId: "dynamic-entities", config: {} },
        // The data page's ledger sub-tab shows only with a wallet brick.
        { opId: "u-2b", type: "enable_brick", brickId: "credit-wallet", config: { creditsPerUnit: 10, minOrderAmount: 100 } },
        {
          opId: "u-3",
          type: "add_entity",
          entity: { name: "invoices", workspaceScoped: true, fields: [{ name: "title", type: "text", required: true, maxLength: 160 }] },
        },
        {
          opId: "u-4",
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

  // Page links: each page's own URL, answered by the host on reload (SPA fallback), in the shell.
  for (const nav of ["overview", "bricks", "data", "workflows", "connections", "history"] as const) {
    await page.goto(`/p/${project}/${nav}`);
    const reload = await page.reload();
    expect(reload?.status()).toBe(200);
    expect(reload?.headers()["content-type"]).toContain("text/html");
    await expect(page.getByTestId(`sidebar-item-${nav}`)).toHaveAttribute("aria-current", "page", { timeout: 30_000 });
    expect(path(page)).toMatch(new RegExp(`^/p/${project}/${nav}`));
    record("page link + reload", `/p/<project>/${nav}`, `200 text/html; sidebar-item-${nav} current`);
  }
  await page.goto(`/o/${org}/connected`);
  await page.reload();
  await expect(page.getByTestId("sidebar-item-connected-apps")).toHaveAttribute("aria-current", "page", { timeout: 30_000 });
  expect(path(page)).toBe(`/o/${org}/connected`);
  record("page link + reload", "/o/<org>/connected", "sidebar-item-connected-apps current");

  // Selections are in the path; reload keeps them.
  await page.goto(`/p/${project}/data`);
  await expect
    .poll(
      retrying(page, () => path(page)),
      { timeout: 30_000 },
    )
    .toBe(`/p/${project}/data/invoices`);
  record("selection (table, automatic)", "/p/<project>/data", "replaced by /p/<project>/data/invoices");
  await page.getByTestId("sidebar-item-bricks").click();
  await expect.poll(retrying(page, () => path(page))).toBe(`/p/${project}/bricks`);
  await page.getByTestId("enabled-brick-card-dynamic-entities").click();
  await expect.poll(retrying(page, () => path(page))).toBe(`/p/${project}/bricks/dynamic-entities`);
  record("selection (brick)", "/p/<project>/bricks", "/p/<project>/bricks/dynamic-entities");
  await page.getByTestId("sidebar-item-workflows").click();
  await expect.poll(retrying(page, () => path(page))).toMatch(new RegExp(`^/p/${project}/workflows`));
  await page.getByTestId("canvas-node-node-pick").click();
  await expect.poll(retrying(page, () => path(page))).toBe(`/p/${project}/workflows/wf-billing`);
  await expect.poll(retrying(page, () => param(page, "step"))).toBe("node-pick");
  record("selection (workflow step)", "/p/<project>/workflows", "/p/<project>/workflows/wf-billing?step=node-pick");
  await page.reload();
  await expect(page.getByTestId("sidebar-item-workflows")).toHaveAttribute("aria-current", "page", { timeout: 30_000 });
  await expect(page.getByTestId("canvas-node-node-pick")).toBeVisible({ timeout: 30_000 });
  expect(path(page)).toBe(`/p/${project}/workflows/wf-billing`);
  expect(param(page, "step")).toBe("node-pick");
  record("reload", "/p/<project>/workflows/wf-billing?step=node-pick", "same page and step");

  // Back and forward through the selections.
  await page.goBack();
  await expect.poll(retrying(page, () => path(page))).toBe(`/p/${project}/workflows`);
  await page.goBack();
  await expect.poll(retrying(page, () => path(page))).toBe(`/p/${project}/bricks/dynamic-entities`);
  await expect(page.getByTestId("sidebar-item-bricks")).toHaveAttribute("aria-current", "page");
  await page.goBack();
  await expect.poll(retrying(page, () => path(page))).toBe(`/p/${project}/bricks`);
  await page.goForward();
  await expect.poll(retrying(page, () => path(page))).toBe(`/p/${project}/bricks/dynamic-entities`);
  await page.goForward();
  await page.goForward();
  await expect.poll(retrying(page, () => param(page, "step"))).toBe("node-pick");
  await expect(page.getByTestId("sidebar-item-workflows")).toHaveAttribute("aria-current", "page");
  record("back/forward", "step -> workflows -> brick -> bricks -> step", "each step restored");

  // Tabs, drawer and filters: validated search params that survive a reload.
  // Story 10.7: an old link's sub-tab is corrected to the Data page's new tabs.
  await page.goto(`/p/${project}/data/invoices?tab=schema`);
  await expect.poll(retrying(page, () => param(page, "tab"))).toBe("fields");
  await page.getByRole("tab", { name: "API" }).click();
  await expect.poll(retrying(page, () => param(page, "tab"))).toBe("api");
  await page.reload();
  await expect(page.getByRole("tab", { name: "API" })).toHaveAttribute("aria-selected", "true", { timeout: 30_000 });
  record("tab", "/p/<project>/data/invoices?tab=api", "API tab after reload");
  await page.goto(`/p/${project}/data/invoices?tab=bogus&bogus=1`);
  await expect(page.getByRole("tab", { name: "Records" })).toHaveAttribute("aria-selected", "true", { timeout: 30_000 });
  await expect.poll(retrying(page, () => new URL(page.url()).search)).toBe("");
  record("invalid search", "/p/<project>/data/invoices?tab=bogus&bogus=1", "Records tab; URL corrected to no search");
  // Story 11.8: an old logs drawer link opens Monitor's Logs tab (a replace), with no drawer; a log facet.
  await page.goto(`/p/${project}/workflows?drawer=logs`);
  await expect(page.getByTestId("structured-logs-panel")).toBeVisible({ timeout: 30_000 });
  await expect.poll(retrying(page, () => path(page))).toBe(`/p/${project}/monitor`);
  expect(param(page, "tab")).toBe("logs");
  expect(param(page, "drawer")).toBeNull();
  await page.getByTestId("logs-level-pill-error").click();
  await expect.poll(retrying(page, () => param(page, "level"))).toBe("error");
  await page.reload();
  await expect(page.getByTestId("logs-level-pill-error")).toHaveAttribute("aria-pressed", "true", { timeout: 30_000 });
  record(
    "old logs drawer + log facet",
    "/p/<project>/workflows?drawer=logs -> /p/<project>/monitor?tab=logs&level=error",
    "Monitor Logs, error level after reload",
  );
  // Story 8.8: the Overview's backend health panel and its `healthWindow`/`healthEnv` params are gone (health returns
  // with Monitor, epic 11), so this run no longer checks them.

  // A proposal review is ?proposal= on the current page.
  const issued = await page.request.post(`/api/orgs/${org}/mcp-tokens`, {
    headers: { origin },
    data: { clientName: "Claude Desktop", projectId: project, scopes: ["read", "edit"] },
  });
  expect(issued.status(), await issued.text()).toBe(201);
  const token = ((await issued.json()) as { token: string }).token;
  const revision = ((await (await page.request.get(`/api/projects/${project}`)).json()) as { revision: number }).revision;
  const mcp = await page.request.post("/mcp", {
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-mcp-client-id": "agent:claude-code",
      "x-mcp-client-name": "Claude Desktop",
    },
    data: {
      jsonrpc: "2.0",
      id: 7801,
      method: "tools/call",
      params: {
        name: "apply_ops",
        arguments: {
          project,
          baseRev: revision,
          mode: "propose",
          summary: "Rename the pick step",
          ops: [{ opId: "u-prop-1", type: "update_node", workflowId: "wf-billing", nodeId: "node-pick", data: { path: "invoice.title" } }],
        },
      },
    },
  });
  expect(mcp.status()).toBe(200);
  const rpc = (await mcp.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
  expect(rpc.result.isError, rpc.result.content[0]?.text).not.toBe(true);
  const proposalId = (JSON.parse(rpc.result.content[0]!.text) as { proposalId: string }).proposalId;
  await page.goto(`/p/${project}/bricks?proposal=${proposalId}`);
  await expect(page.getByTestId("proposal-review-bar")).toBeVisible({ timeout: 30_000 });
  await page.reload();
  await expect(page.getByTestId("proposal-review-bar")).toBeVisible({ timeout: 30_000 });
  expect(path(page)).toBe(`/p/${project}/bricks`);
  expect(param(page, "proposal")).toBe(proposalId);
  await page.getByTestId("proposal-exit-review").click();
  await expect(page.getByTestId("proposal-review-bar")).toHaveCount(0);
  await expect.poll(retrying(page, () => param(page, "proposal"))).toBeNull();
  await page.goto(`/p/${project}/bricks?proposal=prop_does_not_exist`);
  await expect(page.getByTestId("sidebar-item-bricks")).toHaveAttribute("aria-current", "page", { timeout: 30_000 });
  await expect
    .poll(
      retrying(page, () => param(page, "proposal")),
      { timeout: 30_000 },
    )
    .toBeNull();
  record("proposal review", "/p/<project>/bricks?proposal=<id>", "review bar after reload; closing drops the param; unknown id dropped");

  // Old links redirect with a replace.
  for (const [from, expected, label] of [
    [`/?nav=data&project=${project}`, new RegExp(`^/p/${project}/data`), "/?nav=data&project=<project>"],
    // Story 11.8: the logs drawer is Monitor's Logs tab.
    [`/?project=${project}&drawer=logs`, new RegExp(`^/p/${project}/monitor$`), "/?project=<project>&drawer=logs"],
    [`/?nav=settings&project=${project}`, new RegExp(`^/p/${project}/overview$`), "/?nav=settings&project=<project>"],
    [`/?nav=connected&project=${project}`, new RegExp(`^/o/${org}/connected$`), "/?nav=connected&project=<project>"],
  ] as const) {
    await page.goto(from);
    await expect
      .poll(
        retrying(page, () => path(page)),
        { timeout: 30_000 },
      )
      .toMatch(expected);
    expect(param(page, "nav")).toBeNull();
    record("old link", label, `redirected to ${path(page).replace(project, "<project>").replace(org, "<org>")}${new URL(page.url()).search}`);
  }

  // Unknown paths, projects and orgs: not-found with a way back.
  for (const [url, kind, label] of [
    ["/nope", "page", "/nope"],
    [`/p/${project}/nope`, "page", "/p/<project>/nope"],
    [`/p/missing-${suffix}/overview`, "project", "/p/<missing>/overview"],
    ["/o/org_missing/connected", "org", "/o/org_missing/connected"],
  ] as const) {
    const res = await page.goto(url);
    expect(res?.status()).toBe(200);
    await expect(page.getByTestId("not-found-page")).toHaveAttribute("data-not-found", kind, { timeout: 30_000 });
    expect(path(page)).toBe(url);
    record("not found", label, `not-found (${kind})`);
  }
  await page.getByTestId("not-found-home-link").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 30_000 });
  await expect.poll(retrying(page, () => path(page))).toMatch(/^\/p\/[^/]+\/overview$/);
  record("not found", "home link", "back to a project's Overview");

  // Signed out: a deep link signs in and comes back to it.
  const context = await browser.newContext({ baseURL: liveUrl });
  const fresh = await context.newPage();
  retryWhenUnreachable(fresh);
  await fresh.goto(`/p/${project}/workflows/wf-billing?step=node-pick`);
  await expect
    .poll(
      retrying(fresh, () => path(fresh)),
      { timeout: 30_000 },
    )
    .toBe("/sign-in");
  await fresh.getByTestId("auth-email-input").fill(email);
  await fresh.getByTestId("auth-password-input").fill(password);
  await fresh.getByTestId("auth-submit-button").click();
  await expect(fresh.getByTestId("sidebar-item-workflows")).toHaveAttribute("aria-current", "page", { timeout: 30_000 });
  expect(path(fresh)).toBe(`/p/${project}/workflows/wf-billing`);
  expect(param(fresh, "step")).toBe("node-pick");
  await context.close();
  record("signed out", "/p/<project>/workflows/wf-billing?step=node-pick", "sign-in, then back to the link");

  const resultPath = process.env.STUDIO_LIVE_REAL_URLS_RESULT;
  if (resultPath) writeFileSync(resultPath, `${JSON.stringify({ story: "7.8", passed: true, rows }, null, 2)}\n`);
});
