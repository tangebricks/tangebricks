// Story 8.8: Overview for a project with content. Every row of the plan's I/O matrix: the next action moving through a
// blocking issue (Fix lands on its field), Inbox items waiting (Review leads to Inbox), never tried (Try your app runs
// the sandbox deploy on the page, story 8.11), changes not live (the rail and "Deploy n changes") and all good (a quiet
// secondary action only); Needs attention with a Fix per issue; What's in your app linking to each page; Recent
// activity opening History, and its error inline with Retry; a viewer (the action disabled with the reason); and an empty
// project's placeholder after Start empty (its template picker is story 8.9's overview-empty.spec.ts). Axe (no unreachable scroll region: the old <pre> is gone) and the tells run on the page.
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import type { Page, Route } from "@playwright/test";
import { e2eAgentOpsWithReview, e2eOwnerApi, e2eProjectToken } from "./project-token.ts";
import { countTells, measureTells } from "./tells.ts";

const API = "http://127.0.0.1:8787";
const PROJECT = `overview-${Date.now().toString(36)}`;
const EMPTY_PROJECT = `overview-empty-${Date.now().toString(36)}`;
const VIEW = '[data-testid="view-overview"]';

const path = (page: Page) => new URL(page.url()).pathname;
const nextAction = (page: Page) => page.getByTestId("overview-status");

async function signIn(page: Page, url: string, who: { email: string; password: string } = { email: "alice@example.com", password: "password12345" }) {
  await page.goto(url);
  await expect(page).toHaveURL(/\/sign-in\?redirect=/);
  await page.getByTestId("auth-email-input").fill(who.email);
  await page.getByTestId("auth-password-input").fill(who.password);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell").or(page.getByTestId("not-found-page"))).toBeVisible({ timeout: 15_000 });
}

/** Ops on the spec's project through its agent token; a change that needs review is proposed and Alice accepts it. */
async function apply(summary: string, ops: unknown[]) {
  const res = await e2eAgentOpsWithReview(PROJECT, { summary, ops });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

let seeded = false;
/** The spec's project in Acme (so the seeded viewer sees it too) with a brick, a data table and a workflow; and an empty one. */
async function seed() {
  if (seeded) return;
  await e2eProjectToken(EMPTY_PROJECT);
  await apply("Seed the overview project", [
    { opId: "ov-1", type: "enable_brick", brickId: "multi-workspace", config: {} },
    { opId: "ov-2", type: "enable_brick", brickId: "dynamic-entities", config: {} },
    {
      opId: "ov-3",
      type: "add_entity",
      entity: { name: "invoices", workspaceScoped: true, fields: [{ name: "title", type: "text", required: true, maxLength: 200 }] },
    },
    {
      opId: "ov-4",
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
  ]);
  seeded = true;
}

let proposals = 0;
/** An agent's suggested change (a pending proposal); returns its id. */
async function propose(summary: string): Promise<string> {
  const token = await e2eProjectToken(PROJECT);
  proposals += 1;
  const res = await fetch(`${API}/api/projects/${PROJECT}/ops`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      mode: "propose",
      summary,
      ops: [{ opId: `ov-prop-${proposals}`, type: "update_node", workflowId: "wf-billing", nodeId: "node-pick", data: { path: `title${proposals}` } }],
    }),
  });
  const body = (await res.json()) as { proposalId?: string; status?: string };
  expect(res.status, JSON.stringify(body)).toBe(200);
  expect(body.status).toBe("pending");
  return String(body.proposalId);
}

async function latestRevision(page: Page): Promise<number> {
  const chip = page.getByTestId("env-chip");
  await expect(chip).toHaveAttribute("data-current-revision", /^r\d+$/);
  return Number(((await chip.getAttribute("data-current-revision")) ?? "r0").slice(1));
}

/** The environments as the server would list them with preview running `deployedRev` (no Cloudflare account connected). */
async function stubPreviewAt(page: Page, deployedRev: number) {
  await page.route(`**/api/projects/${PROJECT}/environments*`, (route: Route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        project: PROJECT,
        orgId: "org",
        activeToken: null,
        sandbox: null,
        environments: [
          {
            projectId: PROJECT,
            orgId: "org",
            envName: "preview",
            target: { type: "byoc", accountId: "acc", tokenRef: "tok", envName: "preview" },
            accountName: "Test account",
            deployedRev,
            buildHash: "b",
            codeHash: "c",
            graphHash: "g",
            status: "active",
            updatedAt: new Date().toISOString(),
          },
        ],
      }),
    }),
  );
}

async function expectAxeClean(page: Page) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).include(VIEW).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
}

async function expectNoTells(page: Page) {
  const findings = await measureTells(page, VIEW);
  expect(countTells(findings), findings.map((f) => `${f.tell} ${f.signature} "${f.sample}"`).join("\n")).toEqual({});
}

test.describe("Story 8.8: Overview for a project with content", () => {
  test("the next action moves through blocking issue, Inbox items, never tried, changes not live and all good", async ({ page }) => {
    test.setTimeout(180_000);
    await signIn(page, `/p/${PROJECT}/overview`);
    await seed();
    await page.goto(`/p/${PROJECT}/overview`);
    await expect(page.getByTestId("overview-contents")).toBeVisible({ timeout: 15_000 });

    // 1. A blocking issue: the sentence names it, and "Fix it" lands on its field.
    const before = await latestRevision(page);
    await apply("Add a brick that needs another", [{ opId: "ov-block", type: "enable_brick", brickId: "user-profile", config: {} }]);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${before + 1}`, { timeout: 15_000 });
    await expect(nextAction(page)).toHaveAttribute("data-next-action", "fix", { timeout: 15_000 });
    await expect(page.getByTestId("overview-status-sentence")).toContainText("The user-profile brick needs another brick");
    await expect(page.getByTestId("readiness-need-MISSING_CAPABILITY_PROVIDER").first()).toBeVisible();
    await expectAxeClean(page);
    await expectNoTells(page);
    await page.getByTestId("overview-next-action").click();
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/bricks/user-profile`);
    await expect(page.getByTestId("inspector-highlighted-field")).toHaveAttribute("data-field-key", "requires", { timeout: 15_000 });

    // The Fix of a Needs attention row lands on the same field.
    await page.goto(`/p/${PROJECT}/overview`);
    await page.getByTestId("readiness-need-MISSING_CAPABILITY_PROVIDER").first().getByRole("button", { name: "Fix" }).click();
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/bricks/user-profile`);
    await expect(page.getByTestId("inspector-highlighted-field")).toHaveAttribute("data-field-key", "requires", { timeout: 15_000 });

    // 2. Inbox items waiting (no blocker): "Review 2 items" leads to Inbox.
    await apply("Remove the brick that needs another", [{ opId: "ov-unblock", type: "remove_brick", brickId: "user-profile" }]);
    const first = await propose("Pick the invoice number instead");
    const second = await propose("Pick the invoice total instead");
    await page.goto(`/p/${PROJECT}/overview`);
    await expect(nextAction(page)).toHaveAttribute("data-next-action", "review", { timeout: 15_000 });
    await expect(page.getByTestId("overview-needs-attention")).toHaveCount(0);
    await expect(page.getByTestId("overview-next-action")).toHaveText("Review 2 items");
    await page.getByTestId("overview-next-action").click();
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/inbox`);
    for (const id of [first, second]) {
      const rejected = await e2eOwnerApi(`/api/projects/${PROJECT}/proposals/${id}/reject`, {});
      expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);
    }

    // 3. Never tried (no sandbox deploy, no blockers, empty Inbox): "Try your app" runs the sandbox deploy right here
    // (story 8.11; try-your-app.spec.ts covers its steps, result and failures).
    await page.goto(`/p/${PROJECT}/overview`);
    await expect(nextAction(page)).toHaveAttribute("data-next-action", "try", { timeout: 15_000 });
    await expect(page.getByTestId("overview-next-action")).toHaveText("Try your app");
    await page.getByTestId("overview-next-action").click();
    await expect(page.getByTestId("overview-try")).toHaveAttribute("data-phase", /^(done|failed)$/, { timeout: 30_000 });

    // 4. Changes not live: preview runs three revisions behind the latest; the rail says so, and the action deploys them.
    const latest = await latestRevision(page);
    await stubPreviewAt(page, latest - 3);
    await page.reload();
    await expect(nextAction(page)).toHaveAttribute("data-next-action", "deploy", { timeout: 15_000 });
    await expect(page.getByTestId("overview-next-action")).toHaveText("Deploy 3 changes");
    await expect(page.getByTestId("overview-status-sentence")).toHaveText(`3 changes are not live yet. Preview runs revision ${latest - 3}.`);
    await expect(page.getByTestId("overview-rail-preview")).toHaveAttribute("data-revision", String(latest - 3));
    await expect(page.getByTestId("overview-rail-preview")).toContainText("3 changes behind");
    await expect(page.getByTestId("overview-rail-latest")).toHaveAttribute("data-revision", String(latest));
    await expectAxeClean(page);
    await expectNoTells(page);
    await page.getByTestId("overview-next-action").click();
    // Story 13.2: no Cloudflare account, so the redesigned sandbox sheet opens, saying why; Esc closes it.
    await expect(page.getByTestId("deploy-plan-sheet")).toHaveAttribute("data-env", "sandbox", { timeout: 15_000 });
    await expect(page.getByTestId("deploy-plan-no-account")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("deploy-plan-sheet")).toHaveCount(0);

    // 5. All good: live is the latest; a calm sentence and only the quiet secondary action. Story 12.15: "Everything is
    // live" is said only of production; this project has Preview only.
    await page.unroute(`**/api/projects/${PROJECT}/environments*`);
    await stubPreviewAt(page, latest);
    await page.reload();
    await expect(nextAction(page)).toHaveAttribute("data-next-action", "all-good", { timeout: 15_000 });
    await expect(page.getByTestId("overview-status-sentence")).toHaveText(`Preview runs revision ${latest}, your latest.`);
    await expect(page.getByTestId("overview-next-action")).toHaveCount(0);
    await page.getByTestId("overview-secondary-action").click();
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/history`);
  });

  test("What's in your app links to each page; Recent activity opens History, and its error stays inline", async ({ page }) => {
    test.setTimeout(120_000);
    await signIn(page, `/p/${PROJECT}/overview`);
    await seed();
    await page.goto(`/p/${PROJECT}/overview`);

    // What's in your app: counts and names, each a link to its own page.
    await expect(page.getByTestId("overview-contents-bricks")).toHaveAttribute("data-count", "2", { timeout: 15_000 });
    await expect(page.getByTestId("overview-contents-tables")).toHaveAttribute("data-count", "1");
    await expect(page.getByTestId("overview-contents-workflows")).toHaveAttribute("data-count", "1");
    await page.getByTestId("overview-tables-invoices").getByRole("link").click();
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/data/invoices`);
    await page.goBack();
    await page.getByTestId("overview-workflows-wf-billing").getByRole("link", { name: "Invoice Billing Flow" }).click();
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/workflows/wf-billing`);
    await page.goBack();

    // Recent activity: at most five rows, newest first; a row opens that change in History.
    const activity = page.getByTestId("overview-activity");
    const rows = activity.getByRole("option");
    await expect(rows.first()).toBeVisible({ timeout: 15_000 });
    expect(await rows.count()).toBeLessThanOrEqual(5);
    await rows.first().click();
    await expect.poll(() => path(page)).toMatch(new RegExp(`^/p/${PROJECT}/history(/\\d+)?$`));

    // A timeline that fails to load: a small error with Retry; the rest of the page is fine.
    let fail = true;
    await page.route(`**/api/projects/${PROJECT}/revisions?limit=100*`, (route: Route) =>
      fail
        ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "boom" } }) })
        : route.continue(),
    );
    await page.goto(`/p/${PROJECT}/overview`);
    const retry = activity.getByRole("button", { name: /Try again/ });
    await expect(retry).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("overview-contents")).toBeVisible();
    await expect(nextAction(page)).not.toHaveAttribute("data-next-action", "loading");
    await expectAxeClean(page);
    fail = false;
    await retry.click();
    await expect(rows.first()).toBeVisible({ timeout: 15_000 });
  });

  test("a viewer sees the sentence with the action disabled and why; an empty project shows the placeholder", async ({ page, browser }) => {
    test.setTimeout(120_000);
    await signIn(page, `/p/${PROJECT}/overview`);
    await seed();
    await propose("A change for the viewer to see counted");

    const viewerContext = await browser.newContext({ baseURL: "http://127.0.0.1:4173", extraHTTPHeaders: { origin: "http://127.0.0.1:4173" } });
    const viewer = await viewerContext.newPage();
    await signIn(viewer, `/p/${PROJECT}/overview`, { email: "viewer@example.com", password: "viewerpass123" });
    await expect(nextAction(viewer)).toHaveAttribute("data-next-action", "review", { timeout: 15_000 });
    const action = viewer.getByTestId("overview-next-action");
    await expect(action).toHaveAttribute("aria-disabled", "true");
    const reasonId = (await action.getAttribute("aria-describedby")) ?? "";
    await expect(viewer.locator(`[id="${reasonId.split(" ").pop()}"]`)).toHaveText(
      "Viewers can't accept or reject suggested changes. Ask an owner, admin or builder.",
    );
    await expectNoTells(viewer);
    await viewerContext.close();

    // An empty project, once Start empty was chosen (story 8.9): a minimal placeholder that leads to Bricks.
    await page.goto(`/p/${EMPTY_PROJECT}/overview`);
    await page.getByRole("button", { name: "Start empty" }).click();
    const empty = page.getByTestId("overview-empty-state");
    await expect(empty).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("overview-status")).toHaveCount(0);
    await expectAxeClean(page);
    await expectNoTells(page);
    await empty.getByRole("button", { name: "Open Bricks" }).click();
    await expect.poll(() => path(page)).toBe(`/p/${EMPTY_PROJECT}/bricks`);
  });

  // Review fix 2: the next action waits for the approval requests as well as the suggested changes, so one approval and
  // no suggested change reads "Review 1 item" from the first action shown, never another action first.
  test("one pending approval and no suggested change: Review 1 item from first paint, with no flip", async ({ page }) => {
    test.setTimeout(120_000);
    await signIn(page, `/p/${PROJECT}/overview`);
    await seed();
    await page.addInitScript(() => {
      const seen: string[] = [];
      (window as unknown as { __nextActions: string[] }).__nextActions = seen;
      new MutationObserver(() => {
        const value = document.querySelector('[data-testid="overview-status"]')?.getAttribute("data-next-action");
        if (value && seen.at(-1) !== value) seen.push(value);
      }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-next-action"] });
    });
    const now = Date.now();
    const approval = {
      approvalId: "apr_overview_1",
      projectId: PROJECT,
      action: "deploy",
      env: "preview",
      target: null,
      blueprintRev: 1,
      planFingerprint: null,
      status: "pending",
      requestedBy: { tokenId: "tok_overview", clientName: "Claude Desktop", userId: null },
      decidedBy: null,
      summary: {},
      createdAt: new Date(now - 60_000).toISOString(),
      decidedAt: null,
      consumedAt: null,
      expiresAt: new Date(now + 3_600_000).toISOString(),
    };
    // No suggested change (another test may have left one), and the approvals answer comes last, as on a slow request.
    await page.route(`**/api/projects/${PROJECT}/proposals*`, (route) =>
      route.request().method() === "GET" ? route.fulfill({ json: { proposals: [] } }) : route.continue(),
    );
    await page.route(`**/api/projects/${PROJECT}/approvals*`, async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await route.fulfill({ json: { approvals: [approval] } });
    });
    await page.goto(`/p/${PROJECT}/overview`);
    await expect(nextAction(page)).toHaveAttribute("data-next-action", "review", { timeout: 15_000 });
    await expect(page.getByTestId("overview-next-action")).toHaveText("Review 1 item");
    const seen = await page.evaluate(() => (window as unknown as { __nextActions: string[] }).__nextActions);
    expect(seen.filter((v) => v !== "loading")).toEqual(["review"]);
    await page.unroute(`**/api/projects/${PROJECT}/approvals*`);
    await page.unroute(`**/api/projects/${PROJECT}/proposals*`);
  });
});
