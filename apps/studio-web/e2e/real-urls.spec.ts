// Story 7.8 (AD-1, AD-2): every existing page, selection, tab and filter has a real URL. Deep links, reload,
// back/forward, `?proposal=`, old `?nav=` links and not-found, against the local servers. Each test works on a project
// of its own (seeded below), so earlier specs cannot change what it sees.
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { e2eProjectToken } from "./project-token.ts";

const test = studioTest();

const PROJECT = `urls-${Date.now().toString(36)}`;

async function signIn(page: Page) {
  await expect(page.getByTestId("auth-screen")).toBeVisible({ timeout: 15_000 });
  await page.getByTestId("auth-email-input").fill("alice@example.com");
  await page.getByTestId("auth-password-input").fill("password12345");
  await page.getByTestId("auth-submit-button").click();
}

const path = (page: Page) => new URL(page.url()).pathname;
const param = (page: Page, key: string) => new URL(page.url()).searchParams.get(key);
const storeState = <T>(page: Page, pick: string): Promise<T> =>
  page.evaluate((expr) => {
    const state = window.__STUDIO_STORE__?.getState() as unknown as Record<string, unknown>;
    return expr.split(".").reduce<unknown>((v, k) => (v as Record<string, unknown> | undefined)?.[k], state);
  }, pick) as Promise<T>;

let seeded = false;
/** Creates the spec's project in Acme (the token helper does that) and gives it a data table and a workflow. */
async function seedProject(page: Page) {
  if (seeded) return;
  await e2eProjectToken(PROJECT);
  const ops = [
    { opId: "u-1", type: "enable_brick", brickId: "multi-workspace", config: {} },
    { opId: "u-2", type: "enable_brick", brickId: "credit-wallet", config: { creditsPerUnit: 10, minOrderAmount: 100 } },
    { opId: "u-3", type: "enable_brick", brickId: "dynamic-entities", config: {} },
    {
      opId: "u-4",
      type: "add_entity",
      entity: { name: "invoices", workspaceScoped: true, fields: [{ name: "title", type: "text", required: true, maxLength: 160 }] },
    },
    {
      opId: "u-5",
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
  const res = await page.request.post(`/api/projects/${PROJECT}/ops`, { data: { author: { type: "human", id: "alice" }, summary: "Seed real-urls", ops } });
  expect(res.ok(), await res.text()).toBe(true);
  seeded = true;
}

/** Signs in through a deep link (the signed-out row of the matrix) and seeds the project. */
async function openSignedIn(page: Page, url: string) {
  await page.goto(url);
  await expect(page).toHaveURL(/\/sign-in\?redirect=/);
  await signIn(page);
  await expect(page.getByTestId("studio-shell").or(page.getByTestId("not-found-page"))).toBeVisible({ timeout: 15_000 });
  await seedProject(page);
}

test.describe("real URLs", () => {
  test("a signed-out deep link signs in and returns to it; selections are in the path; reload and back/forward restore them", async ({ page }) => {
    test.setTimeout(120_000);
    // The project does not exist until seeded; sign in on a page that needs none, then deep-link.
    await openSignedIn(page, "/p/acme-saas/connections");
    expect(path(page)).toBe("/p/acme-saas/connections");
    await expect(page.getByTestId("sidebar-item-connections")).toHaveAttribute("aria-current", "page");

    // Page link: the data page of the project, in the shell. The schema tab selects its first table (a replace).
    await page.goto(`/p/${PROJECT}/data`);
    await expect(page.getByTestId("sidebar-item-data")).toHaveAttribute("aria-current", "page");
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/data/invoices`);

    // Select a brick.
    await page.getByTestId("sidebar-item-bricks").click();
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/bricks`);
    await page.getByTestId("enabled-brick-card-credit-wallet").click();
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/bricks/credit-wallet`);

    // Select a workflow, then a step.
    await page.getByTestId("sidebar-item-workflows").click();
    await expect.poll(() => path(page)).toMatch(new RegExp(`^/p/${PROJECT}/workflows`));
    await page.getByTestId("canvas-node-node-pick").click();
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/workflows/wf-billing`);
    expect(param(page, "step")).toBe("node-pick");

    // Reload: the same page and selection.
    await page.reload();
    await expect(page.getByTestId("sidebar-item-workflows")).toHaveAttribute("aria-current", "page", { timeout: 15_000 });
    expect(await storeState(page, "selection")).toEqual({ kind: "node", id: "node-pick", workflowId: "wf-billing" });

    // Back through the workflows page to the brick, forward again to the step.
    await page.goBack();
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/workflows`);
    await page.goBack();
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/bricks/credit-wallet`);
    await expect(page.getByTestId("sidebar-item-bricks")).toHaveAttribute("aria-current", "page");
    await expect.poll(() => storeState(page, "selection")).toEqual({ kind: "brick", id: "credit-wallet" });
    await page.goBack();
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/bricks`);
    await expect.poll(() => storeState(page, "selection")).toBeNull();
    await page.goForward();
    await page.goForward();
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/workflows`);
    await page.goForward();
    await expect.poll(() => param(page, "step")).toBe("node-pick");
    await expect.poll(() => storeState(page, "selection")).toEqual({ kind: "node", id: "node-pick", workflowId: "wf-billing" });

    // A data table straight from its URL.
    await page.goto(`/p/${PROJECT}/data/invoices`);
    await expect(page.getByTestId("sidebar-item-data")).toHaveAttribute("aria-current", "page");
    await expect.poll(() => storeState(page, "selection")).toEqual({ kind: "entity", id: "invoices" });
  });

  test("tabs, the drawer and filters are validated search params that survive a reload", async ({ page }) => {
    test.setTimeout(120_000);
    await openSignedIn(page, "/p/acme-saas/overview");

    // Data tab (story 10.7). An old link's sub-tab is corrected to the new page's place (a replace).
    await page.goto(`/p/${PROJECT}/data/invoices?tab=schema`);
    await expect.poll(() => param(page, "tab")).toBe("fields");
    await expect(page.getByRole("tab", { name: /Fields/ })).toHaveAttribute("aria-selected", "true", { timeout: 15_000 });
    await page.getByRole("tab", { name: "API" }).click();
    await expect.poll(() => param(page, "tab")).toBe("api");
    await page.reload();
    await expect(page.getByRole("tab", { name: "API" })).toHaveAttribute("aria-selected", "true", { timeout: 15_000 });

    // An invalid value falls back to the default and an unknown param goes, with the URL corrected (a replace).
    await page.goto(`/p/${PROJECT}/data/invoices?tab=bogus&nav=data&bogus=1`);
    await expect(page.getByRole("tab", { name: "Records" })).toHaveAttribute("aria-selected", "true", { timeout: 15_000 });
    await expect.poll(() => new URL(page.url()).search).toBe("");

    // Story 11.8: an old logs drawer link opens Monitor's Logs tab (a replace), with no drawer on Workflows; a log facet.
    await page.goto(`/p/${PROJECT}/workflows?drawer=logs`);
    await expect(page.getByTestId("structured-logs-panel")).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/monitor`);
    expect(param(page, "tab")).toBe("logs");
    expect(param(page, "drawer")).toBeNull();
    await expect(page.getByTestId("logs-drawer")).toHaveCount(0);
    await page.getByTestId("logs-level-pill-error").click();
    await expect.poll(() => param(page, "level")).toBe("error");
    await page.reload();
    await expect(page.getByTestId("structured-logs-panel")).toBeVisible({ timeout: 15_000 });
    expect(await storeState(page, "view.monitorLogs.level")).toBe("error");
    // Story 9.8: Runs in the header opens the runs drawer (`drawer=runs`); its filters live only with it.
    await page.goto(`/p/${PROJECT}/workflows`);
    await page.getByTestId("workflow-runs-button").click();
    await expect.poll(() => param(page, "drawer")).toBe("runs");
    await expect(page.getByTestId("runs-drawer")).toBeVisible();
    await page.goto(`/p/${PROJECT}/workflows?drawer=logs&runStatus=failed&logRunId=run_x`);
    await expect(page.getByTestId("structured-logs-panel")).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => param(page, "runStatus")).toBeNull();
    await expect.poll(() => param(page, "run")).toBe("run_x");
    await page.goto(`/p/${PROJECT}/workflows?drawer=sideways`);
    await expect(page.getByTestId("runs-drawer")).toHaveCount(0, { timeout: 15_000 });
    await expect(page.getByTestId("logs-drawer")).toHaveCount(0);
    await expect.poll(() => param(page, "drawer")).toBeNull();

    // Story 8.8: the Overview's old health panel params are unknown now, and dropped from the URL.
    await page.goto(`/p/${PROJECT}/overview?healthWindow=24h`);
    await expect(page.getByTestId("view-overview")).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => param(page, "healthWindow")).toBeNull();
  });

  test("a proposal review is ?proposal= on the current page; reload restores it, closing removes it, an unknown id is dropped", async ({ page }) => {
    test.setTimeout(120_000);
    await openSignedIn(page, "/p/acme-saas/overview");
    const token = await e2eProjectToken(PROJECT);
    const revision = ((await (await page.request.get(`/api/projects/${PROJECT}`)).json()) as { revision: number }).revision;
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
            project: PROJECT,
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
    expect(rpc.result.isError).not.toBe(true);
    const proposalId = (JSON.parse(rpc.result.content[0]!.text) as { proposalId: string }).proposalId;

    await page.goto(`/p/${PROJECT}/bricks?proposal=${proposalId}`);
    await expect(page.getByTestId("proposal-preview-strip")).toBeVisible({ timeout: 15_000 });
    expect(path(page)).toBe(`/p/${PROJECT}/bricks`);
    await expect.poll(() => param(page, "proposal")).toBe(proposalId);

    await page.reload();
    await expect(page.getByTestId("proposal-preview-strip")).toBeVisible({ timeout: 15_000 });
    expect(path(page)).toBe(`/p/${PROJECT}/bricks`);

    // Story 8.5: the slim strip's Exit preview ends it on this page
    await page.getByTestId("proposal-exit-preview").click();
    await expect(page.getByTestId("proposal-preview-strip")).toHaveCount(0);
    await expect.poll(() => param(page, "proposal")).toBeNull();

    // Back to Inbox, rejected there (story 8.5: only Inbox decides), then the URL that named it again: the param is
    // dropped (a replace) and no later URL carries it.
    await page.goto(`/p/${PROJECT}/bricks?proposal=${proposalId}`);
    await expect(page.getByTestId("proposal-preview-strip")).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("proposal-back-to-inbox").click();
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/inbox/${proposalId}`);
    expect(param(page, "proposal")).toBeNull();
    await page.getByTestId("inbox-reject").click();
    await expect(page.getByTestId("inbox-detail")).toHaveAttribute("data-status", "rejected", { timeout: 15_000 });
    await page.goto(`/p/${PROJECT}/bricks?proposal=${proposalId}`);
    await expect.poll(() => param(page, "proposal"), { timeout: 15_000 }).toBeNull();
    await expect(page.getByTestId("proposal-preview-strip")).toHaveCount(0);
    await page.getByTestId("sidebar-item-data").click();
    await expect.poll(() => path(page)).toMatch(new RegExp(`^/p/${PROJECT}/data`));
    expect(param(page, "proposal")).toBeNull();

    await page.goto(`/p/${PROJECT}/bricks?proposal=prop_does_not_exist`);
    await expect(page.getByTestId("sidebar-item-bricks")).toHaveAttribute("aria-current", "page", { timeout: 15_000 });
    await expect.poll(() => param(page, "proposal"), { timeout: 15_000 }).toBeNull();
    await expect(page.getByTestId("proposal-preview-strip")).toHaveCount(0);
  });

  test("old ?nav= links redirect; unknown paths and projects show not-found with a way back", async ({ page }) => {
    await openSignedIn(page, "/p/acme-saas/overview");

    await page.goto(`/?nav=data&project=${PROJECT}`);
    await expect.poll(() => path(page)).toMatch(new RegExp(`^/p/${PROJECT}/data`));
    expect(param(page, "nav")).toBeNull();

    // Story 11.8: the logs drawer is Monitor's Logs tab.
    await page.goto(`/?project=${PROJECT}&drawer=logs`);
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/monitor`);
    expect(param(page, "tab")).toBe("logs");
    expect(param(page, "drawer")).toBeNull();
    await expect(page.getByTestId("structured-logs-panel")).toBeVisible({ timeout: 15_000 });

    await page.goto(`/?nav=settings&project=${PROJECT}`);
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/overview`);

    await page.goto(`/?nav=connected&project=${PROJECT}`);
    await expect.poll(() => path(page)).toMatch(/^\/o\/[^/]+\/connected$/);
    await expect(page.getByTestId("sidebar-item-connected-apps")).toHaveAttribute("aria-current", "page");

    for (const [url, kind] of [
      ["/nope", "page"],
      [`/p/${PROJECT}/nope`, "page"],
      ["/p/missing-project/overview", "project"],
      ["/o/org_missing/connected", "org"],
    ] as const) {
      await page.goto(url);
      await expect(page.getByTestId("not-found-page")).toHaveAttribute("data-not-found", kind, { timeout: 15_000 });
      expect(path(page)).toBe(url);
    }
    await page.getByTestId("not-found-home-link").click();
    await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => path(page)).toMatch(/^\/p\/[^/]+\/overview$/);
  });
});
