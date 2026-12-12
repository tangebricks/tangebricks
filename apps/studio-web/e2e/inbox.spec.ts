// Story 8.1: the Inbox tracer. Every row of the plan's I/O matrix: the pending list (newest first; agent, title, age and
// change count per row), opening an item by click, Enter and the arrow keys with the URL following and a reload
// restoring it, an unknown id, Accept all (a revision is created and the item moves to done), a refused accept (the copy
// module's sentence; the item stays), Reject, a suggestion arriving live (no reload), `?show=done`, a viewer (actions
// disabled with the role helper's reason), the teaching empty state, and the loading and error states. Axe and the tells
// run on the page in each state they are measured in.
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { e2eProjectToken } from "./project-token.ts";
import { countTells, measureTells } from "./tells.ts";

const API = "http://127.0.0.1:8787";
const PROJECT = `inbox-${Date.now().toString(36)}`;
const EMPTY_PROJECT = `inbox-empty-${Date.now().toString(36)}`;
const VIEW = '[data-testid="view-inbox"]';

const path = (page: Page) => new URL(page.url()).pathname;
const param = (page: Page, key: string) => new URL(page.url()).searchParams.get(key);

async function signIn(page: Page, url: string, who: { email: string; password: string } = { email: "alice@example.com", password: "password12345" }) {
  await page.goto(url);
  await expect(page).toHaveURL(/\/sign-in\?redirect=/);
  await page.getByTestId("auth-email-input").fill(who.email);
  await page.getByTestId("auth-password-input").fill(who.password);
  await page.getByTestId("auth-submit-button").click();
  // The project may not exist yet (seed runs after the first sign-in): then the not-found page shows.
  await expect(page.getByTestId("studio-shell").or(page.getByTestId("not-found-page"))).toBeVisible({ timeout: 15_000 });
}

let seeded = false;
/** The spec's project in Acme (so the seeded viewer sees it too), with a workflow to suggest changes to; and an empty one. */
async function seed() {
  if (seeded) return;
  await e2eProjectToken(PROJECT);
  await e2eProjectToken(EMPTY_PROJECT);
  const token = await e2eProjectToken(PROJECT);
  const res = await fetch(`${API}/api/projects/${PROJECT}/ops`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      mode: "apply",
      summary: "Seed the inbox project",
      ops: [
        {
          opId: "i-1",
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
    }),
  });
  expect(res.ok, await res.text()).toBe(true);
  seeded = true;
}

let proposals = 0;
/** An agent's suggested change through MCP (a pending proposal) with `n` changes; returns its id. */
async function propose(summary: string, changes = 1): Promise<string> {
  const token = await e2eProjectToken(PROJECT);
  const revision = ((await (await fetch(`${API}/api/projects/${PROJECT}`, { headers: { authorization: `Bearer ${token}` } })).json()) as { revision: number })
    .revision;
  proposals += 1;
  const ops = Array.from({ length: changes }, (_, i) => ({
    opId: `i-prop-${proposals}-${i}`,
    type: "update_node",
    workflowId: "wf-billing",
    nodeId: "node-pick",
    data: { path: `invoice.title${proposals}${i}` },
  }));
  const res = await fetch(`${API}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 8100 + proposals,
      method: "tools/call",
      params: { name: "apply_ops", arguments: { project: PROJECT, baseRev: revision, mode: "propose", summary, ops } },
    }),
  });
  expect(res.status).toBe(200);
  const rpc = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
  expect(rpc.result.isError, rpc.result.content[0]?.text).not.toBe(true);
  return (JSON.parse(rpc.result.content[0]!.text) as { proposalId: string }).proposalId;
}

const rows = (page: Page) => page.locator(VIEW).getByRole("option");

async function expectAxeClean(page: Page) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).include(VIEW).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
}

/** Story 8.5: axe over the whole page (the canvas preview strip sits outside the Inbox view). */
async function expectAxeCleanPage(page: Page) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page })
    .include('[data-testid="proposal-preview-strip"]')
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
}

async function expectNoTells(page: Page) {
  const findings = await measureTells(page, VIEW);
  expect(countTells(findings), findings.map((f) => `${f.tell} ${f.signature} "${f.sample}"`).join("\n")).toEqual({});
}

test.describe("Story 8.1: the Inbox tracer", () => {
  test("lists pending suggestions newest first, opens them by click and keyboard with the URL following, and accepts all", async ({ page }) => {
    test.setTimeout(150_000);
    await signIn(page, `/p/${PROJECT}/overview`);
    await seed();
    const older = await propose("Pick the invoice number instead");
    const newer = await propose("Pick the invoice total and the currency\nThe agent read the billing brief.", 2);

    // The sidebar's Inbox item is the real page now, and current on it.
    await page.goto(`/p/${PROJECT}/overview`);
    await page.getByTestId("sidebar-item-inbox").click();
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/inbox`);
    await expect(page.getByTestId("sidebar-item-inbox")).toHaveAttribute("aria-current", "page");

    // Pending list: newest first; each row the title, the agent and change count, and the age.
    await expect(rows(page)).toHaveCount(2, { timeout: 15_000 });
    await expect(rows(page).nth(0)).toContainText("Pick the invoice total and the currency");
    // story 8.4: the change count is a tag after the agent
    await expect(rows(page).nth(0)).toContainText("Claude Desktop");
    await expect(rows(page).nth(0).locator("[data-slot=list-row-tags]")).toHaveText("2 changes");
    await expect(rows(page).nth(0)).toContainText(/just now|\d+ min ago/);
    await expect(rows(page).nth(1)).toContainText("Pick the invoice number instead");
    await expect(rows(page).nth(1).locator("[data-slot=list-row-tags]")).toHaveText("1 change");
    await expect(page.getByRole("tab", { name: /To review/ })).toContainText("2");

    // Click: the detail on the right, the raw id in the path.
    await rows(page).nth(0).click();
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/inbox/${newer}`);
    const detail = page.getByTestId("inbox-detail");
    await expect(detail).toHaveAttribute("data-proposal-id", newer);
    await expect(page.getByTestId("inbox-detail-title")).toHaveText("Pick the invoice total and the currency");
    await expect(page.getByTestId("inbox-detail-summary")).toContainText("The agent read the billing brief.");
    await expect(page.getByTestId("inbox-detail-agent")).toHaveText("Claude Desktop");
    // story 8.4: the changes are diff rows grouped under the workflow they touch
    await expect(page.getByTestId("inbox-detail-changes").locator("[data-slot=diff-group]")).toHaveAttribute("aria-label", "Workflow Invoice Billing Flow");
    await expect(page.getByTestId("inbox-detail-changes").locator("[data-slot=diff-row]")).toHaveCount(2);
    await expect(page.getByTestId("inbox-accept-all")).toHaveText(/^Accept all 2 changes as revision \d+$/);

    // A click on another row adds a history entry: Back returns to the item before.
    await rows(page).nth(1).click();
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/inbox/${older}`);
    await expect(detail).toHaveAttribute("data-proposal-id", older);
    await page.goBack();
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/inbox/${newer}`);
    await expect(detail).toHaveAttribute("data-proposal-id", newer);

    // Keyboard: Down moves to the next row and the detail follows; Up comes back. Arrow moves replace the history
    // entry, so Back afterwards leaves the item the arrows started from behind as well.
    await rows(page).nth(0).focus();
    await page.keyboard.press("ArrowDown");
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/inbox/${older}`);
    await expect(detail).toHaveAttribute("data-proposal-id", older);
    await expect(rows(page).nth(1)).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/inbox/${newer}`);

    // Enter opens a focused row that is not selected yet (focus alone selects nothing).
    await rows(page).nth(1).focus();
    await expect(rows(page).nth(1)).toBeFocused();
    await expect(rows(page).nth(1)).toHaveAttribute("aria-selected", "false");
    expect(path(page)).toBe(`/p/${PROJECT}/inbox/${newer}`);
    await page.keyboard.press("Enter");
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/inbox/${older}`);
    await expect(rows(page).nth(1)).toHaveAttribute("aria-selected", "true");

    // A reload restores the selection.
    await page.reload();
    await expect(page.getByTestId("inbox-detail")).toHaveAttribute("data-proposal-id", older, { timeout: 15_000 });
    await expect(rows(page).nth(1)).toHaveAttribute("aria-selected", "true");

    await expectAxeClean(page);
    await expectNoTells(page);

    // Accept all: a revision is created, the item moves to done and stays open as Accepted.
    const before = Number(((await page.getByTestId("env-chip").getAttribute("data-current-revision")) ?? "r0").slice(1));
    await page.getByTestId("inbox-accept-all").click();
    await expect(page.getByTestId("inbox-detail")).toHaveAttribute("data-status", "accepted", { timeout: 15_000 });
    await expect(page.getByTestId("inbox-detail-outcome")).toContainText("Accepted");
    await expect(page.getByTestId("inbox-detail-outcome")).toContainText(`as revision ${before + 1}`);
    // The actions left: focus is on the item's heading, not the page, and the outcome was said aloud.
    await expect(page.getByTestId("inbox-detail-title")).toBeFocused();
    await expect(page.getByTestId("inbox-detail-announcement")).toHaveText(`Accepted. Revision ${before + 1} created.`);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${before + 1}`, { timeout: 15_000 });
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).nth(0)).toContainText("Pick the invoice total and the currency");
    const state = (await (await page.request.get(`/api/projects/${PROJECT}`)).json()) as {
      state: { workflows: Array<{ id: string; nodes: Array<{ id: string; data: Record<string, unknown> }> }> };
    };
    const node = state.state.workflows.find((w) => w.id === "wf-billing")!.nodes.find((n) => n.id === "node-pick")!;
    expect(String(node.data.path)).toMatch(/^invoice\.title\d+0$/);

    // Show done: the accepted item is listed there, with what happened.
    await page.getByRole("tab", { name: /Done/ }).click();
    await expect.poll(() => param(page, "show")).toBe("done");
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).nth(0)).toContainText("Accepted");
    await expect(rows(page).nth(0)).toContainText("Pick the invoice number instead");
    await expect(page.getByTestId("inbox-detail")).toHaveAttribute("data-proposal-id", older);
    // done items have no actions
    await expect(page.getByTestId("inbox-accept-all")).toHaveCount(0);
    await expectNoTells(page);
  });

  test("reject, a refused accept, a suggestion arriving live, an unknown id, and the loading and error states", async ({ page }) => {
    test.setTimeout(150_000);
    await signIn(page, `/p/${PROJECT}/overview`);
    await seed();
    const target = await propose("Pick the customer email");

    // Unknown id: the list stays, with "This item no longer exists".
    await page.goto(`/p/${PROJECT}/inbox/prop_does_not_exist`);
    await expect(page.getByTestId("inbox-missing")).toContainText("This item no longer exists", { timeout: 15_000 });
    await expect(page.locator(VIEW).getByRole("listbox")).toBeVisible();

    // A refused accept: the copy module's sentence, and the item stays pending.
    await page.goto(`/p/${PROJECT}/inbox/${target}`);
    await expect(page.getByTestId("inbox-detail")).toHaveAttribute("data-proposal-id", target, { timeout: 15_000 });
    await page.route(`**/api/projects/${PROJECT}/proposals/${target}/accept`, (route) =>
      route.fulfill({ status: 422, json: { error: { code: "VALIDATION_FAILED", message: "bad_ref: node-pick" } } }),
    );
    await page.getByTestId("inbox-accept-all").click();
    await expect(page.getByTestId("inbox-detail-error")).toContainText("The change would leave the project broken. Fix the issues it lists, then try again.");
    // story 8.4: the code is only in the collapsed Details; everything shown outside it is plain words
    const refusal = page.getByTestId("inbox-detail-error");
    const shown = await refusal.evaluate((el) => {
      const copy = el.cloneNode(true) as HTMLElement;
      copy.querySelector("details")?.remove();
      return copy.textContent ?? "";
    });
    expect(shown).toContain("The change would leave the project broken. Fix the issues it lists, then try again.");
    expect(shown).not.toContain("VALIDATION_FAILED");
    expect(shown).not.toContain("bad_ref");
    await expect(refusal.locator("details code")).toBeHidden();
    await refusal.getByText("Details", { exact: true }).click();
    await expect(refusal.locator("details code")).toHaveText("VALIDATION_FAILED");
    await expect(page.getByTestId("inbox-detail")).toHaveAttribute("data-status", "pending");
    await expect(rows(page).filter({ hasText: "Pick the customer email" })).toHaveCount(1);
    await page.unroute(`**/api/projects/${PROJECT}/proposals/${target}/accept`);

    // Reject: the row moves to done as Rejected.
    await page.getByTestId("inbox-reject").click();
    await expect(page.getByTestId("inbox-detail")).toHaveAttribute("data-status", "rejected", { timeout: 15_000 });
    await expect(page.getByTestId("inbox-detail-outcome")).toContainText("Rejected");
    await expect(page.getByTestId("inbox-detail-title")).toBeFocused();
    await expect(page.getByTestId("inbox-detail-announcement")).toHaveText("Rejected.");
    await expect(rows(page).filter({ hasText: "Pick the customer email" })).toHaveCount(0);
    await page.goto(`/p/${PROJECT}/inbox?show=done`);
    await expect(rows(page).filter({ hasText: "Pick the customer email" })).toContainText("Rejected", { timeout: 15_000 });

    // Live arrival: a new suggestion appears without a reload (the WebSocket frame invalidates the list).
    await page.goto(`/p/${PROJECT}/inbox`);
    // loaded (rows or the empty state), not still loading
    await expect(page.locator(`${VIEW} [data-slot="list"]:not([data-state="loading"])`)).toBeVisible({ timeout: 15_000 });
    const countBefore = await rows(page).count();
    const reloads: string[] = [];
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) reloads.push(frame.url());
    });
    await propose("Pick the due date");
    await expect(rows(page)).toHaveCount(countBefore + 1, { timeout: 15_000 });
    await expect(rows(page).nth(0)).toContainText("Pick the due date");
    expect(reloads).toEqual([]);

    // Loading, then an error with Retry, then the list.
    let release: () => void = () => undefined;
    const held = new Promise<void>((done) => (release = done));
    // The list keeps failing until Retry is pressed: a refetch the project WebSocket asks for in between (its
    // `connected` frame after a navigation) must not mend the list before the test presses Retry.
    let recovered = false;
    await page.route(`**/api/projects/${PROJECT}/proposals`, async (route) => {
      if (route.request().method() !== "GET" || recovered) return route.continue();
      await held;
      await route.fulfill({ status: 503, json: { error: { code: "REQUEST_FAILED", message: "upstream timeout" } } });
    });
    await page.goto(`/p/${PROJECT}/inbox`);
    await expect(page.locator(`${VIEW} [data-slot="list"][data-state="loading"]`)).toBeVisible({ timeout: 15_000 });
    release();
    const error = page.locator(`${VIEW} [data-slot="list"][data-state="error"]`);
    await expect(error).toContainText("The server couldn't finish that just now. Try again in a moment.", { timeout: 15_000 });
    await expectNoTells(page);
    // With an item in the path, the list's error is the whole answer: no detail that could only say "Loading".
    await page.goto(`/p/${PROJECT}/inbox/${target}`);
    await expect(error).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("inbox-no-selection")).toHaveCount(0);
    await expect(page.getByTestId("inbox-detail")).toHaveCount(0);
    const retry = error.getByRole("button", { name: "Try again" });
    await expect(retry).toBeVisible();
    recovered = true;
    await retry.click();
    await expect(rows(page).first()).toBeVisible({ timeout: 15_000 });
    await page.unroute(`**/api/projects/${PROJECT}/proposals`);
  });

  test("a viewer sees the actions disabled with the reason; an empty Inbox teaches and links to connecting an agent", async ({ page, browser }) => {
    test.setTimeout(150_000);
    await signIn(page, `/p/${EMPTY_PROJECT}/inbox`);
    await seed();
    const pendingId = await propose("Pick the invoice reference");

    // Empty: the teaching empty state, whose action opens the Agents page's Connect an agent sheet (story 11.14).
    await page.goto(`/p/${EMPTY_PROJECT}/inbox`);
    const empty = page.locator(`${VIEW} [data-slot="empty-state"]`);
    await expect(empty).toContainText("Your coding agent's suggested changes wait here for your review.", { timeout: 15_000 });
    // (story 8.5: the Inbox holds approval requests too, so it says what approving is for)
    await expect(empty).toContainText(
      "Connect a coding agent and ask it for a change. Nothing changes in your app until you accept it, and nothing ships until you approve it.",
    );
    await expectAxeClean(page);
    await expectNoTells(page);
    await empty.getByRole("button", { name: "Connect your coding agent" }).click();
    await expect.poll(() => path(page)).toBe(`/p/${EMPTY_PROJECT}/agents`);
    await expect.poll(() => new URL(page.url()).searchParams.get("connect")).toBe("1");
    await expect(page.getByRole("dialog", { name: "Connect an agent" })).toBeVisible({ timeout: 15_000 });
    // the done filter is empty too, and says what it is for
    await page.goto(`/p/${EMPTY_PROJECT}/inbox?show=done`);
    await expect(empty).toContainText("Suggested changes you accept or reject move here.", { timeout: 15_000 });

    // Viewer: Accept and Reject are disabled, with the role helper's reason shown.
    const viewerContext = await browser.newContext({ baseURL: "http://127.0.0.1:4173", extraHTTPHeaders: { origin: "http://127.0.0.1:4173" } });
    const viewer = await viewerContext.newPage();
    await signIn(viewer, `/p/${PROJECT}/inbox/${pendingId}`, { email: "viewer@example.com", password: "viewerpass123" });
    await expect(viewer.getByTestId("inbox-detail")).toHaveAttribute("data-proposal-id", pendingId, { timeout: 15_000 });
    const reason = "Viewers can't accept or reject suggested changes. Ask an owner, admin or builder.";
    await expect(viewer.getByTestId("inbox-accept-all")).toHaveAttribute("aria-disabled", "true");
    await expect(viewer.getByTestId("inbox-reject")).toHaveAttribute("aria-disabled", "true");
    await expect(viewer.getByTestId("inbox-detail").getByText(reason).filter({ visible: true })).toHaveCount(1);
    await expectAxeClean(viewer);
    await expectNoTells(viewer);
    await viewerContext.close();
  });
});

// Story 8.4: suggested change review. Every row of the plan's I/O matrix: the review detail (plain summary, facts strip,
// the "Nothing changes until you accept" callout, rows grouped under their objects with checkboxes), accept selected (2
// of 3, the bar naming the revision, the item done as Partly accepted), a partial accept that would add a blocking need
// (refused with its reason, the code in Details, the item still pending), a risky item (the Risky tag in the list and
// the detail with its reasons), the filters in the URL (reload keeps them, an unknown value is corrected), Show on
// canvas and back, a viewer (checkboxes and actions disabled with the reason), and the keyboard. Axe and the tells run
// on the page in the states they are measured in. Its own project, so the 8.1 tests' accepts never move its revision.
const REVIEW_PROJECT = `inbox-review-${Date.now().toString(36)}`;

let reviewSeeded = false;
async function seedReview() {
  if (reviewSeeded) return;
  const token = await e2eProjectToken(REVIEW_PROJECT);
  const res = await fetch(`${API}/api/projects/${REVIEW_PROJECT}/ops`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      mode: "apply",
      summary: "Seed the inbox review project",
      ops: [
        {
          opId: "r-1",
          type: "add_workflow",
          workflow: {
            id: "wf-billing",
            name: "Invoice Billing Flow",
            nodes: [
              { id: "node-trigger", type: "trigger.manual", label: "Manual Trigger", data: {} },
              { id: "node-pick", type: "transform.pick", label: "Pick Invoice Title", data: { path: "title" } },
              { id: "node-legacy", type: "transform.pick", label: "Pick Legacy Code", data: { path: "legacy" } },
            ],
            edges: [
              { id: "edge-1", source: "node-trigger", target: "node-pick", sourceHandle: "out", targetHandle: "in" },
              { id: "edge-2", source: "node-pick", target: "node-legacy", sourceHandle: "out", targetHandle: "in" },
            ],
          },
        },
      ],
    }),
  });
  expect(res.ok, await res.text()).toBe(true);
  reviewSeeded = true;
}

let reviewProposals = 0;
/** An agent's suggested change with the given ops (their opIds made unique); returns its id and the opIds. */
async function proposeOps(summary: string, ops: Array<Record<string, unknown>>): Promise<{ id: string; opIds: string[] }> {
  const token = await e2eProjectToken(REVIEW_PROJECT);
  const revision = (
    (await (await fetch(`${API}/api/projects/${REVIEW_PROJECT}`, { headers: { authorization: `Bearer ${token}` } })).json()) as { revision: number }
  ).revision;
  reviewProposals += 1;
  const withIds = ops.map((op, i) => ({ opId: `r-prop-${reviewProposals}-${i}`, ...op }));
  const res = await fetch(`${API}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 8400 + reviewProposals,
      method: "tools/call",
      params: { name: "apply_ops", arguments: { project: REVIEW_PROJECT, baseRev: revision, mode: "propose", summary, ops: withIds } },
    }),
  });
  expect(res.status).toBe(200);
  const rpc = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
  expect(rpc.result.isError, rpc.result.content[0]?.text).not.toBe(true);
  return { id: (JSON.parse(rpc.result.content[0]!.text) as { proposalId: string }).proposalId, opIds: withIds.map((o) => o.opId) };
}

/** 3 changes in 2 objects: two to the workflow's steps, one new data table. */
const threeChangeOps = (n: number) => [
  { type: "update_node", workflowId: "wf-billing", nodeId: "node-pick", data: { path: `invoice.number${n}` } },
  { type: "update_node", workflowId: "wf-billing", nodeId: "node-trigger", label: `Start billing ${n}` },
  { type: "add_entity", entity: { name: `invoices_${n}`, fields: [{ name: "number", type: "text" }] } },
];

const detail = (page: Page) => page.getByTestId("inbox-detail");
const bar = (page: Page) => page.getByRole("region", { name: "Review this suggested change" });
const changeBox = (page: Page, name: RegExp) => page.getByTestId("inbox-detail-changes").getByRole("checkbox", { name });

test.describe("Story 8.4: suggested change review in Inbox", () => {
  test("the review detail, then accept 2 of 3 changes as the revision the bar names", async ({ page }) => {
    test.setTimeout(150_000);
    await signIn(page, `/p/${REVIEW_PROJECT}/overview`);
    await seedReview();
    const { id, opIds } = await proposeOps("Number the invoices and store them", threeChangeOps(1));

    await page.goto(`/p/${REVIEW_PROJECT}/inbox/${id}`);
    await expect(detail(page)).toHaveAttribute("data-proposal-id", id, { timeout: 15_000 });
    // The plain summary is the server's (AD-9); the facts are what the server gave.
    await expect(page.getByTestId("inbox-detail-plain-summary")).not.toBeEmpty();
    await expect(page.getByTestId("inbox-fact-changes")).toHaveText("3 changes");
    await expect(page.getByTestId("inbox-fact-objects")).toHaveText("Invoice Billing Flow workflow, invoices_1 data table");
    await expect(page.getByTestId("inbox-fact-risk")).toHaveText("Normal");
    await expect(page.getByTestId("inbox-detail-callout")).toContainText("Nothing changes until you accept.");
    const groups = page.getByTestId("inbox-detail-changes").locator("[data-slot=diff-group]");
    await expect(groups).toHaveCount(2);
    await expect(groups.nth(0)).toHaveAttribute("aria-label", "Workflow Invoice Billing Flow");
    await expect(groups.nth(1)).toHaveAttribute("aria-label", "Data table invoices_1");
    await expect(groups.nth(0).locator("[data-slot=diff-row]")).toHaveCount(2);
    // The row: the old and the new value
    await expect(groups.nth(0).locator("[data-slot=diff-row]").nth(0)).toContainText('{"path":"invoice.number1"}');

    const before = Number(((await page.getByTestId("env-chip").getAttribute("data-current-revision")) ?? "r0").slice(1));
    const next = before + 1;
    await expect(page.getByTestId("inbox-accept-all")).toHaveText(`Accept all 3 changes as revision ${next}`);
    await expect(page.getByTestId("inbox-fact-after")).toHaveText(`Revision ${next}, not live until you deploy`);
    await expectAxeClean(page);
    await expectNoTells(page);

    // Keyboard: a row's checkbox takes Space; the bar's actions are in the tab order.
    const tableRow = changeBox(page, /Data table\s*Add/);
    await tableRow.focus();
    await page.keyboard.press("Space");
    await expect(tableRow).toHaveAttribute("aria-checked", "false");
    await expect(bar(page)).toContainText("2 of 3 changes chosen");
    const acceptSelected = page.getByTestId("inbox-accept-selected");
    await expect(acceptSelected).toHaveText(`Accept 2 changes as revision ${next}`);
    await expect(page.getByTestId("inbox-accept-all")).toHaveText("Accept all 3");
    await expectAxeClean(page);
    await expectNoTells(page);

    // The bar is reached with Tab from the changes; Enter accepts the chosen ones.
    await tableRow.focus();
    for (let i = 0; i < 10; i += 1) {
      await page.keyboard.press("Tab");
      if ((await acceptSelected.evaluate((el) => el === document.activeElement)) === true) break;
    }
    await expect(acceptSelected).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(detail(page)).toHaveAttribute("data-status", "partially_accepted", { timeout: 15_000 });
    await expect(page.getByTestId("inbox-detail-outcome")).toContainText("Partly accepted");
    await expect(page.getByTestId("inbox-detail-outcome")).toContainText("2 of 3 changes");
    await expect(page.getByTestId("inbox-detail-outcome")).toContainText(`as revision ${next}`);
    await expect(page.getByTestId("inbox-detail-announcement")).toHaveText(`Partly accepted. Revision ${next} created.`);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${next}`, { timeout: 15_000 });
    const listed = (await (await page.request.get(`/api/projects/${REVIEW_PROJECT}/proposals`)).json()) as {
      proposals: Array<{ proposalId: string; status: string; acceptedOpIds: string[] }>;
    };
    expect(listed.proposals.find((p) => p.proposalId === id)).toMatchObject({ status: "partially_accepted", acceptedOpIds: [opIds[0], opIds[1]] });
    const state = (await (await page.request.get(`/api/projects/${REVIEW_PROJECT}`)).json()) as {
      state: { entities: Array<{ name: string }>; workflows: Array<{ id: string; nodes: Array<{ id: string; data: Record<string, unknown> }> }> };
    };
    expect(state.state.entities.map((e) => e.name)).not.toContain("invoices_1");
    expect(state.state.workflows[0]!.nodes.find((n) => n.id === "node-pick")!.data.path).toBe("invoice.number1");
  });

  test("a partial accept that would add a blocking need is refused with its reason, and Show on canvas goes and comes back", async ({ page }) => {
    test.setTimeout(150_000);
    await signIn(page, `/p/${REVIEW_PROJECT}/overview`);
    await seedReview();
    const { id } = await proposeOps("Pick the invoice amount", [
      { type: "add_node", workflowId: "wf-billing", node: { id: "node-amount", type: "transform.pick", label: "Pick Amount", data: { path: "amount" } } },
      {
        type: "connect_edges",
        workflowId: "wf-billing",
        edges: [{ id: "edge-amount", source: "node-pick", target: "node-amount", sourceHandle: "out", targetHandle: "in" }],
      },
    ]);
    await page.goto(`/p/${REVIEW_PROJECT}/inbox/${id}`);
    await expect(detail(page)).toHaveAttribute("data-proposal-id", id, { timeout: 15_000 });

    // Only the new step, not its connection: it would be a step nothing reaches.
    await changeBox(page, /Connection/).click();
    await page.getByTestId("inbox-accept-selected").click();
    const error = page.getByTestId("inbox-detail-error");
    await expect(error).toContainText("Accepting only the chosen changes would leave your app broken.", { timeout: 15_000 });
    await expect(page.getByTestId("inbox-detail-error-reasons")).toHaveText(`The step "Pick Amount" isn't connected to the trigger.`);
    // The code is only in the collapsed Details
    const shown = await error.evaluate((el) => {
      const copy = el.cloneNode(true) as HTMLElement;
      copy.querySelector("details")?.remove();
      return copy.textContent ?? "";
    });
    expect(shown).not.toContain("VALIDATION_FAILED");
    expect(shown).not.toContain("orphan_node");
    await expect(error.locator("details code")).toBeHidden();
    await error.getByText("Details", { exact: true }).click();
    await expect(error.locator("details code")).toContainText("VALIDATION_FAILED");
    await expect(error.locator("details code")).toContainText("orphan_node");
    await expect(detail(page)).toHaveAttribute("data-status", "pending");
    await expectAxeClean(page);
    await expectNoTells(page);
    // The reason stays in view while the choice is adjusted.
    await changeBox(page, /Connection/).click();
    await expect(changeBox(page, /Connection/)).toHaveAttribute("aria-checked", "true");
    await expect(page.getByTestId("inbox-detail-error-reasons")).toHaveText(`The step "Pick Amount" isn't connected to the trigger.`);
  });

  test("Show on canvas carries the chosen changes there and back; Back to Inbox goes back to the item's entry and focuses it", async ({ page }) => {
    /** The changes the canvas preview shows (story 8.5: the strip has no checkboxes; the store holds the choice). */
    const previewed = () =>
      page.evaluate(
        () =>
          (window as unknown as { __STUDIO_STORE__?: { getState: () => { selectedProposalOpIds: string[] } } }).__STUDIO_STORE__?.getState()
            .selectedProposalOpIds ?? null,
      );
    test.setTimeout(150_000);
    await signIn(page, `/p/${REVIEW_PROJECT}/overview`);
    await seedReview();
    const { id, opIds } = await proposeOps("Number the invoices a third time", threeChangeOps(3));
    await page.goto(`/p/${REVIEW_PROJECT}/inbox`);
    await rows(page).filter({ hasText: "Number the invoices a third time" }).click();
    await expect(detail(page)).toHaveAttribute("data-proposal-id", id, { timeout: 15_000 });
    const next = Number(((await page.getByTestId("env-chip").getAttribute("data-current-revision")) ?? "r0").slice(1)) + 1;

    // Tick 2 of 3 in Inbox, then Show on canvas: the canvas preview has the same 2.
    await changeBox(page, /Data table\s*Add/).click();
    await expect(page.getByTestId("inbox-accept-selected")).toHaveText(`Accept 2 changes as revision ${next}`);
    await page.getByTestId("inbox-show-on-canvas").click();
    await expect.poll(() => path(page)).toBe(`/p/${REVIEW_PROJECT}/workflows/wf-billing`);
    await expect.poll(() => param(page, "proposal")).toBe(id);
    await expect(page.getByTestId("proposal-preview-strip")).toBeVisible({ timeout: 15_000 });
    await expect.poll(previewed).toEqual([opIds[0], opIds[1]]);
    // Story 8.5: nothing is accepted or rejected on the canvas
    await expect(page.getByTestId("proposal-preview-strip").getByRole("button")).toHaveText(["Back to Inbox", "Exit preview"]);
    await expectAxeCleanPage(page);

    // Back to Inbox: the same 2 are ticked, the heading has focus, the live region says so, and the canvas entry is gone.
    await page.getByTestId("proposal-back-to-inbox").click();
    await expect.poll(() => path(page)).toBe(`/p/${REVIEW_PROJECT}/inbox/${id}`);
    expect(param(page, "proposal")).toBeNull();
    await expect(detail(page)).toHaveAttribute("data-proposal-id", id);
    await expect(page.getByTestId("proposal-preview-strip")).toHaveCount(0);
    await expect(page.getByTestId("inbox-detail-title")).toBeFocused();
    await expect(page.getByTestId("live-sync-announcer")).toContainText("Back in Inbox");
    await expect(changeBox(page, /Data table\s*Add/)).toHaveAttribute("aria-checked", "false");
    // both workflow rows are ticked (so is their group's select-all); the data table row is not
    await expect(changeBox(page, /Select all 2 changes in Workflow/)).toHaveAttribute("aria-checked", "true");
    await expect(page.getByTestId("inbox-detail-changes").locator("[data-slot=diff-row]").getByRole("checkbox", { checked: true })).toHaveCount(2);
    await expect(page.getByTestId("inbox-accept-selected")).toHaveText(`Accept 2 changes as revision ${next}`);
    // A choice changed in Inbox reaches the canvas the next time.
    await changeBox(page, /Changed\s*Step\s*Start billing|Changed\s*Step\s*Manual Trigger/).click();
    await expect(page.getByTestId("inbox-accept-selected")).toHaveText(`Accept 1 change as revision ${next}`);
    await page.getByTestId("inbox-show-on-canvas").click();
    await expect(page.getByTestId("proposal-preview-strip")).toBeVisible({ timeout: 15_000 });
    await expect.poll(previewed).toEqual([opIds[0]]);
    await page.getByTestId("proposal-back-to-inbox").click();
    await expect.poll(() => path(page)).toBe(`/p/${REVIEW_PROJECT}/inbox/${id}`);
    await expect(page.getByTestId("inbox-accept-selected")).toHaveText(`Accept 1 change as revision ${next}`);
    // Back to Inbox went back in history to the item's own entry, so there is no second Inbox entry: browser Back now
    // leaves the item for the list it was opened from.
    await page.goBack();
    await expect.poll(() => path(page)).toBe(`/p/${REVIEW_PROJECT}/inbox`);
    expect(param(page, "proposal")).toBeNull();

    // Story 8.5: a preview not opened from Inbox (here, loaded straight from its URL) leads there too, since the item
    // is accepted or rejected only in Inbox; Exit preview ends it and stays on the canvas.
    await page.goto(`/p/${REVIEW_PROJECT}/workflows/wf-billing?proposal=${id}`);
    await expect(page.getByTestId("proposal-preview-strip")).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("proposal-exit-preview").click();
    await expect(page.getByTestId("proposal-preview-strip")).toHaveCount(0);
    await expect.poll(() => param(page, "proposal")).toBeNull();
    expect(path(page)).toBe(`/p/${REVIEW_PROJECT}/workflows/wf-billing`);
    await page.goto(`/p/${REVIEW_PROJECT}/workflows/wf-billing?proposal=${id}`);
    await expect(page.getByTestId("proposal-preview-strip")).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("proposal-back-to-inbox").click();
    await expect.poll(() => path(page)).toBe(`/p/${REVIEW_PROJECT}/inbox/${id}`);
    await expect(detail(page)).toHaveAttribute("data-proposal-id", id);
  });

  test("a risky item is tagged Risky with its reasons; the risky filter lives in the URL; a viewer can't accept", async ({ page, browser }) => {
    test.setTimeout(150_000);
    await signIn(page, `/p/${REVIEW_PROJECT}/overview`);
    await seedReview();
    const risky = await proposeOps("Remove the legacy step", [{ type: "remove_node", workflowId: "wf-billing", nodeId: "node-legacy" }]);
    const normal = await proposeOps("Number the invoices again", threeChangeOps(2));

    await page.goto(`/p/${REVIEW_PROJECT}/inbox`);
    const riskyRow = rows(page).filter({ hasText: "Remove the legacy step" });
    await expect(riskyRow.locator("[data-slot=list-row-tags] [data-slot=tag]")).toHaveText(["Risky", "1 change"], { timeout: 15_000 });
    await expect(rows(page).filter({ hasText: "Number the invoices again" }).locator("[data-slot=list-row-tags] [data-slot=tag]")).toHaveText(["3 changes"]);
    await riskyRow.click();
    await expect.poll(() => path(page)).toBe(`/p/${REVIEW_PROJECT}/inbox/${risky.id}`);
    await expect(page.getByTestId("inbox-fact-risk")).toHaveText("Risky");
    await expect(page.getByTestId("inbox-detail-risk")).toContainText("Review this one with care.");
    await expect(page.getByTestId("inbox-detail-risk").getByRole("listitem")).not.toHaveCount(0);

    // The filter: a switch that writes ?filter=risky; a reload keeps it.
    await page.getByRole("switch", { name: "Only risky changes" }).click();
    await expect.poll(() => param(page, "filter")).toBe("risky");
    await expect(rows(page).filter({ hasText: "Number the invoices again" })).toHaveCount(0);
    await expect(riskyRow).toHaveCount(1);
    await page.reload();
    await expect(page.locator(VIEW)).toHaveAttribute("data-filter", "risky", { timeout: 15_000 });
    await expect(page.getByRole("switch", { name: "Only risky changes" })).toHaveAttribute("aria-checked", "true");
    await expect(riskyRow).toHaveCount(1, { timeout: 15_000 });
    await expect(rows(page).filter({ hasText: "Number the invoices again" })).toHaveCount(0);
    await expectAxeClean(page);
    await expectNoTells(page);
    // An unknown value is corrected (the param goes).
    await page.goto(`/p/${REVIEW_PROJECT}/inbox?filter=everything`);
    await expect.poll(() => param(page, "filter")).toBeNull();
    await expect(page.locator(VIEW)).toHaveAttribute("data-filter", "all", { timeout: 15_000 });

    // Viewer: the checkboxes and every action disabled, with the reason said once, in the bar; the checkboxes point to it.
    const viewerContext = await browser.newContext({ baseURL: "http://127.0.0.1:4173", extraHTTPHeaders: { origin: "http://127.0.0.1:4173" } });
    const viewer = await viewerContext.newPage();
    await signIn(viewer, `/p/${REVIEW_PROJECT}/inbox/${normal.id}`, { email: "viewer@example.com", password: "viewerpass123" });
    await expect(detail(viewer)).toHaveAttribute("data-proposal-id", normal.id, { timeout: 15_000 });
    const reason = "Viewers can't accept or reject suggested changes. Ask an owner, admin or builder.";
    await expect(bar(viewer).locator("[data-slot=action-bar-status]")).toHaveText(reason);
    await expect(viewer.getByTestId("inbox-detail-changes").locator("[data-slot=diff-list-reason]")).toHaveCount(0);
    await expect(viewer.getByText(reason, { exact: true }).filter({ visible: true })).toHaveCount(1);
    const statusId = await bar(viewer).locator("[data-slot=action-bar-status]").getAttribute("id");
    expect(statusId).toBeTruthy();
    const boxes = viewer.getByTestId("inbox-detail-changes").getByRole("checkbox");
    await expect(boxes).toHaveCount(5);
    for (const box of await boxes.all()) {
      await expect(box).toHaveAttribute("data-disabled", "");
      await expect(box).toHaveAttribute("aria-describedby", statusId!);
    }
    await expect(viewer.getByTestId("inbox-accept-all")).toHaveAttribute("aria-disabled", "true");
    await expect(viewer.getByTestId("inbox-reject")).toHaveAttribute("aria-disabled", "true");
    await boxes.first().click({ force: true });
    await expect(boxes.first()).toHaveAttribute("aria-checked", "true");
    await expectAxeClean(viewer);
    await expectNoTells(viewer);
    await viewerContext.close();
  });
});
