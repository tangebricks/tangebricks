// Story 8.7: History as one timeline. Every row of the plan's I/O matrix: the timeline (changes and deploys in one list,
// newest first; each row its author, plain title, type and time), the author, type and time filters in the URL (a
// reload keeps them; an author the timeline doesn't list is kept and says so; an unknown value is dropped), a selected
// row's plain diff with the selection in the path (a reload restores it; leading zeros are corrected; an unknown
// revision says so), Revert to this on an older revision (a confirm naming what changes, then a new revision at the top,
// its heading focused), Undo on the latest only, a real conflict (a teammate's revision lands between load and Undo:
// the card offers Review the latest change, nothing is sent again, and the teammate's revision survives), compare any
// two (the same revision twice is prevented), the audit log tab, a viewer (Revert and Undo disabled with the reason;
// retention per its gate, now in Settings and reached from History's link), the arrow keys, and the loading, error and empty states. Axe and the tells run on the page in
// each state.
//
// The deploy is real: the agent deploys revision 2 to preview through the deploy endpoint (the e2e backend's deploy
// client is the in-memory fake), and the timeline reads it from the real activity endpoint.
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { e2eOwnerApi, e2eProjectToken } from "./project-token.ts";
import { holdAcmeCloudflareTokens, releaseAcmeCloudflareTokens } from "./acme-cloudflare-tokens.ts";
import { countTells, measureTells } from "./tells.ts";

const API = "http://127.0.0.1:8787";
const STAMP = Date.now().toString(36);
const PROJECT = `history-${STAMP}`;
const EMPTY_PROJECT = `history-empty-${STAMP}`;
const CONFLICT_PROJECT = `history-conflict-${STAMP}`;
const VIEW = '[data-testid="view-history"]';
const SETTINGS = '[data-testid="view-settings"]';
/** The project's activity (the timeline's deploys) and revisions requests, matched by path whatever their query. */
const ACTIVITY = (url: URL) => url.pathname === `/api/projects/${PROJECT}/activity`;
const REVISIONS = (url: URL) => url.pathname === `/api/projects/${PROJECT}/revisions`;
/** A Cloudflare token the e2e backend's fake deploy client accepts. */
const CF_TOKEN = "cf_scoped_valid_token_e2e_story87_8899";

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

/** A change by Alice (the signed-in page's session). */
async function humanOps(page: Page, project: string, summary: string, ops: unknown[]) {
  const res = await page.request.post(`/api/projects/${project}/ops`, { data: { summary, ops } });
  expect(res.ok(), await res.text()).toBe(true);
}

/** A change by Claude Desktop (the project's agent token). */
async function agentOps(project: string, token: string, summary: string, ops: unknown[]) {
  const res = await fetch(`${API}/api/projects/${project}/ops`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ mode: "apply", summary, ops }),
  });
  expect(res.ok, await res.text()).toBe(true);
}

const table = (opId: string, name: string, field: string) => ({
  opId,
  type: "add_entity",
  entity: { name, workspaceScoped: true, fields: [{ name: field, type: "text", required: true }] },
});

interface Seeded {
  /** The deploy of revision 2 to preview, made by Claude Desktop. */
  deployId: string;
}

let seeded: Seeded | null = null;
/**
 * The spec's project in Acme (so the seeded viewer sees it too): Alice adds the invoices table (r1), Claude Desktop adds
 * a workflow (r2) and deploys it to preview, Alice adds the customers table (r3). An empty project beside it.
 */
async function seed(page: Page): Promise<Seeded> {
  if (seeded) return seeded;
  await e2eProjectToken(EMPTY_PROJECT);
  const token = await e2eProjectToken(PROJECT);
  // The bricks that handle the tables, so the project is ready to deploy.
  await humanOps(page, PROJECT, "Add the invoices table", [
    table("h-1", "invoices", "title"),
    { opId: "h-1b", type: "enable_brick", brickId: "multi-workspace", config: {} },
    { opId: "h-1c", type: "enable_brick", brickId: "dynamic-entities", config: {} },
  ]);
  await agentOps(PROJECT, token, "Add the billing workflow", [
    {
      opId: "h-2",
      type: "add_workflow",
      workflow: {
        id: "wf-billing",
        name: "Invoice Billing Flow",
        nodes: [{ id: "node-trigger", type: "trigger.manual", label: "Manual Trigger", data: {} }],
        edges: [],
      },
    },
  ]);
  // A real deploy of revision 2 to preview, by the agent, between revision 2 and revision 3.
  const orgs = (await e2eOwnerApi("/api/orgs", undefined, "GET")).body as { orgs?: Array<{ id: string; slug?: string }> };
  const acme = orgs.orgs?.find((o) => o.slug === "acme") ?? orgs.orgs?.[0];
  expect(acme, "Alice's org").toBeTruthy();
  // The Cloudflare token lives only for this deploy: saved in its turn, revoked right after (acme-cloudflare-tokens.ts),
  // so no new Acme project picks it up as its deploy target meanwhile.
  await holdAcmeCloudflareTokens();
  const saved = await e2eOwnerApi(`/api/orgs/${acme!.id}/cloudflare-tokens/verify-and-save`, {
    token: CF_TOKEN,
    accountName: "E2E Story 8.7 Account",
    projectId: PROJECT,
  });
  expect(saved.status, JSON.stringify(saved.body)).toBeLessThan(300);
  await new Promise((done) => setTimeout(done, 1_100));
  // An agent's deploy waits for a person's approval (AD-V8): the agent asks, Alice approves, the agent deploys.
  const deploy = (body: Record<string, unknown>) =>
    fetch(`${API}/api/projects/${PROJECT}/environments/preview/deploy`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const asked = (await (await deploy({})).json()) as { error?: { code?: string; approvalId?: string } };
  expect(asked.error?.code, JSON.stringify(asked)).toBe("APPROVAL_REQUIRED");
  const approved = await e2eOwnerApi(`/api/projects/${PROJECT}/approvals/${asked.error!.approvalId}/approve`, {});
  expect(approved.status, JSON.stringify(approved.body)).toBeLessThan(300);
  const deployed = await deploy({ approvalId: asked.error!.approvalId });
  const deployBody = (await deployed.json()) as { deployId?: string; revision?: number };
  expect(deployed.ok, JSON.stringify(deployBody)).toBe(true);
  expect(deployBody.revision).toBe(2);
  await releaseAcmeCloudflareTokens();
  await new Promise((done) => setTimeout(done, 1_100));
  await humanOps(page, PROJECT, "Add the customers table", [table("h-3", "customers", "email")]);
  seeded = { deployId: String(deployBody.deployId) };
  return seeded;
}

const list = (page: Page) => page.locator(VIEW).getByRole("listbox", { name: "Changes and deploys" });
const rows = (page: Page) => list(page).getByRole("option");
/** The row whose second line ends with "revision <n>". */
const revisionRow = (page: Page, n: number) => rows(page).filter({ has: page.getByText(new RegExp(`· revision ${n}$`)) });

async function pick(page: Page, field: string, option: string | RegExp) {
  await page.locator(VIEW).getByRole("combobox", { name: field }).click();
  await page.getByRole("option", { name: option, exact: typeof option === "string" }).click();
}

async function expectAxeClean(page: Page, scope = VIEW) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).include(scope).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
}

async function expectNoTells(page: Page, scope = VIEW) {
  const findings = await measureTells(page, scope);
  expect(countTells(findings), findings.map((f) => `${f.tell} ${f.signature} "${f.sample}"`).join("\n")).toEqual({});
}

async function envRevision(page: Page): Promise<number> {
  return Number(((await page.getByTestId("env-chip").getAttribute("data-current-revision")) ?? "r0").slice(1));
}

test.describe("Story 8.7: History as one timeline", () => {
  // Acme's deploy tokens are shared: this spec takes its turn (see acme-cloudflare-tokens.ts).
  test.afterEach(releaseAcmeCloudflareTokens);

  test("one timeline; filter by author; revert to an earlier revision; undo; compare two; the audit log; reload on a row", async ({ page }) => {
    test.setTimeout(180_000);
    await signIn(page, `/p/${PROJECT}/overview`);
    const { deployId } = await seed(page);

    // The sidebar's History item opens the page.
    await page.goto(`/p/${PROJECT}/overview`);
    await page.getByTestId("sidebar-item-history").click();
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/history`);
    await expect(page.getByTestId("sidebar-item-history")).toHaveAttribute("aria-current", "page");

    // One list, newest first: each row its plain title, type, author, revision and age. The deploy is the real one.
    // Story 12.15: Alice's decision on the agent's deploy request is a row too, with who decided and who asked.
    await expect(rows(page)).toHaveCount(5, { timeout: 15_000 });
    await expect(rows(page).nth(0)).toContainText("Add the customers data table");
    await expect(rows(page).nth(0)).toContainText("Change · You · revision 3");
    await expect(rows(page).nth(0)).toContainText(/just now|\d+ min ago/);
    await expect(rows(page).nth(1)).toContainText("Deployed revision 2 to preview");
    await expect(rows(page).nth(1)).toContainText("Deploy · Claude Desktop");
    await expect(rows(page).nth(2)).toContainText("Approved deploying revision 2 to preview");
    await expect(rows(page).nth(2)).toContainText("Approval · You · asked by Claude Desktop");
    await expect(rows(page).nth(3)).toContainText("Add the Invoice Billing Flow workflow");
    await expect(rows(page).nth(3)).toContainText("Change · Claude Desktop · revision 2");
    await expect(rows(page).nth(4)).toContainText("Add the invoices data table");
    // The timeline's content is the tab panel the Timeline tab controls.
    const panel = page.locator(VIEW).getByRole("tabpanel");
    await expect(panel).toHaveAttribute("aria-labelledby", (await page.locator(VIEW).getByRole("tab", { name: "Timeline" }).getAttribute("id")) ?? "");
    await expectAxeClean(page);
    await expectNoTells(page);

    // Filter by author: the agent's revision and its deploy are one author (one entry in the filter); the URL holds it,
    // a reload keeps it.
    await page.locator(VIEW).getByRole("combobox", { name: "Author" }).click();
    await expect(page.getByRole("option", { name: "Claude Desktop", exact: true })).toHaveCount(1);
    await page.getByRole("option", { name: "Claude Desktop", exact: true }).click();
    await expect.poll(() => param(page, "author")).toBe("agent:Claude Desktop");
    await expect(rows(page)).toHaveCount(2);
    await expect(rows(page).nth(0)).toContainText("Deployed revision 2 to preview");
    await expect(rows(page).nth(1)).toContainText("revision 2");
    await page.reload();
    await expect(rows(page)).toHaveCount(2, { timeout: 15_000 });
    await expect(page.locator(VIEW).getByRole("combobox", { name: "Author" })).toContainText("Claude Desktop");
    // An author the timeline doesn't list is kept, and says so; an unknown value is dropped.
    await page.goto(`/p/${PROJECT}/history?author=agent%3ANobody&since=bogus`);
    const empty = page.locator(`${VIEW} [data-slot="empty-state"]`);
    await expect(empty).toContainText("Nobody has no changes or deploys in the history.", { timeout: 15_000 });
    await expect.poll(() => new URL(page.url()).search).toBe("?author=agent%3ANobody");
    await expect(page.locator(VIEW).getByRole("combobox", { name: "Author" })).toContainText("Nobody");
    await empty.getByRole("button", { name: "Clear filters" }).click();
    await expect.poll(() => new URL(page.url()).search).toBe("");
    await expect(rows(page)).toHaveCount(5, { timeout: 15_000 });

    // Type: deploys only; the deploy row is selected by `?deploy=`, and leads to its revision.
    await pick(page, "Type", "Deploys");
    await expect.poll(() => param(page, "type")).toBe("deploys");
    // Story 12.15: the Deploys type keeps the approval decisions; one opens with who decided and who asked.
    await expect(rows(page)).toHaveCount(2);
    await rows(page).nth(1).click();
    await expect(page.getByTestId("history-detail")).toHaveAttribute("data-kind", "approval");
    await expect.poll(() => param(page, "approval")).not.toBeNull();
    await expect(page.getByTestId("history-detail-title")).toHaveText("Approved deploying revision 2 to preview");
    await expect(page.getByTestId("history-detail-author")).toHaveText("You");
    await expect(page.getByTestId("history-detail-requester")).toHaveText("Asked by Claude Desktop");
    await expectAxeClean(page);
    await rows(page).nth(0).click();
    expect(param(page, "approval")).toBeNull();
    await expect.poll(() => param(page, "deploy")).toBe(deployId);
    await expect(page.getByTestId("history-detail")).toHaveAttribute("data-kind", "deploy");
    await expect(page.getByTestId("history-detail-title")).toHaveText("Deployed revision 2 to preview");
    await expect(page.getByTestId("history-detail-author")).toHaveText("Claude Desktop");
    await page.getByTestId("history-show-revision").click();
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/history/2`);
    expect(param(page, "deploy")).toBeNull();
    // Time: the last 24 hours keeps everything here.
    await pick(page, "Type", "Changes and deploys");
    await pick(page, "Time", "Last 24 hours");
    await expect.poll(() => param(page, "since")).toBe("24h");
    await expect(rows(page)).toHaveCount(5);
    await pick(page, "Time", "Any time");
    await expect.poll(() => param(page, "since")).toBeNull();

    // A revision written with leading zeros is the same revision: the path is corrected.
    await page.goto(`/p/${PROJECT}/history/0001`);
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/history/1`);

    // The selected row's plain diff; Undo is not offered on an older revision.
    await expect(page.getByTestId("history-detail-diff")).toContainText("Adds the table Invoices", { timeout: 15_000 });
    await expect(page.getByTestId("history-undo")).toHaveCount(0);

    // Revert to this: a confirm naming what changes, then a new revision at the top, selected, its heading focused.
    const before = await envRevision(page);
    expect(before).toBe(3);
    await page.getByTestId("history-revert").click();
    const confirm = page.getByRole("dialog", { name: "Go back to revision 1?" });
    await expect(confirm).toContainText("Studio makes a new revision that deletes the table Customers");
    await expect(confirm).toContainText("The 2 changes made after revision 1 stay in History.");
    await confirm.getByRole("button", { name: "Revert to revision 1" }).click();
    await expect.poll(() => path(page), { timeout: 15_000 }).toBe(`/p/${PROJECT}/history/4`);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r4", { timeout: 15_000 });
    await expect(rows(page).nth(0)).toContainText("Went back to revision 1", { timeout: 15_000 });
    await expect(page.getByTestId("history-detail")).toHaveAttribute("data-revision", "4");
    await expect(page.getByTestId("history-detail-title")).toBeFocused();
    await expect(page.getByTestId("history-announcement")).toHaveText("Revision 4 created.");
    const state = (await (await page.request.get(`/api/projects/${PROJECT}`)).json()) as { state: { entities: Array<{ name: string }> } };
    expect(state.state.entities.map((e) => e.name)).toEqual(["invoices"]);

    // Undo on the latest revision only: it puts back what the revert removed.
    await page.getByTestId("history-undo").click();
    await expect.poll(() => path(page), { timeout: 15_000 }).toBe(`/p/${PROJECT}/history/5`);
    await expect(rows(page).nth(0)).toContainText("Went back to revision 3", { timeout: 15_000 });
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r5", { timeout: 15_000 });
    await expect(page.getByTestId("history-detail-title")).toBeFocused();
    await expect(page.getByTestId("history-announcement")).toHaveText("Revision 5 created.");

    // Compare any two: the same revision is not offered; one in the URL is dropped.
    await page.locator(VIEW).getByRole("combobox", { name: "Compare with" }).click();
    await expect(page.getByRole("option", { name: /^Revision 5:/ })).toHaveCount(0);
    await page.getByRole("option", { name: /^Revision 1:/ }).click();
    await expect.poll(() => param(page, "compare")).toBe("1");
    await expect(page.getByTestId("history-compare")).toContainText("From revision 1 to revision 5");
    await expect(page.getByTestId("history-compare-diff")).toContainText("Adds the table Customers", { timeout: 15_000 });
    await page.goto(`/p/${PROJECT}/history/5?compare=5`);
    await expect(page.getByTestId("history-detail")).toHaveAttribute("data-revision", "5", { timeout: 15_000 });
    await expect.poll(() => param(page, "compare")).toBeNull();

    // A reload restores the selected row; the arrow keys move through the list with the detail following.
    await page.goto(`/p/${PROJECT}/history/5?compare=1`);
    await page.reload();
    await expect(page.getByTestId("history-detail")).toHaveAttribute("data-revision", "5", { timeout: 15_000 });
    await expect(rows(page).nth(0)).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("history-compare-diff")).toBeVisible({ timeout: 15_000 });
    await expectAxeClean(page);
    await expectNoTells(page);
    await rows(page).nth(0).focus();
    await page.keyboard.press("ArrowDown");
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/history/4`);
    await expect(rows(page).nth(1)).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/history/3`);
    await page.keyboard.press("ArrowUp");
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/history/4`);

    // An unknown revision says so, beside the list.
    await page.goto(`/p/${PROJECT}/history/999`);
    await expect(page.getByTestId("history-missing")).toContainText("This change no longer exists", { timeout: 15_000 });
    await expect(list(page)).toBeVisible();

    // The audit log is a tab: the reverts are there, in plain words with their action names.
    await page.goto(`/p/${PROJECT}/history`);
    await page.locator(VIEW).getByRole("tab", { name: "Audit log" }).click();
    await expect.poll(() => param(page, "tab")).toBe("audit");
    const audit = page.getByTestId("history-audit");
    await expect(audit.locator('[data-action="project.revert"]').first()).toContainText("Went back to an earlier revision", { timeout: 15_000 });
    await expect(audit.locator('[data-action="project.revert"]').first()).toContainText("project.revert");
    const auditTab = page.locator(VIEW).getByRole("tab", { name: "Audit log" });
    await expect(page.locator(VIEW).getByRole("tabpanel")).toHaveAttribute("aria-labelledby", (await auditTab.getAttribute("id")) ?? "");
    await page.reload();
    await expect(page.getByTestId("history-audit")).toBeVisible({ timeout: 15_000 });
    await expect(auditTab).toHaveAttribute("aria-selected", "true");
    await expectAxeClean(page);
    await expectNoTells(page);
  });

  test("a real conflict: a teammate's revision lands between load and Undo; nothing is sent again and the teammate's revision survives", async ({ page }) => {
    test.setTimeout(150_000);
    await signIn(page, `/p/${CONFLICT_PROJECT}/overview`);
    const token = await e2eProjectToken(CONFLICT_PROJECT);
    await humanOps(page, CONFLICT_PROJECT, "Add the invoices table", [table("c-1", "invoices", "title")]);
    await humanOps(page, CONFLICT_PROJECT, "Add the customers table", [table("c-2", "customers", "email")]);

    // This tab's live updates are held back while the teammate commits, so it still shows revision 2 when the person
    // presses Undo: the server sees a stale base and refuses. Nothing about the refusal is stubbed. They are held from the
    // page's first frame: a `connected` frame let through just before the hold starts a timeline reload, and when that
    // reload is answered after the teammate's commit the tab learns revision 3 anyway and Undo turns into Revert under
    // the click (seen on CI's Linux runner, where the frame often arrives late).
    let hold = true;
    await page.routeWebSocket(/\/api\/projects\/[^/]+\/ws/, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((message) => server.send(message));
      server.onMessage((message) => {
        if (!hold) ws.send(message);
      });
    });
    const reverts: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && new URL(request.url()).pathname === `/api/projects/${CONFLICT_PROJECT}/revert`) reverts.push(request.postData() ?? "");
    });

    await page.goto(`/p/${CONFLICT_PROJECT}/history/2`);
    await expect(page.getByTestId("history-undo")).toBeVisible({ timeout: 15_000 });
    await agentOps(CONFLICT_PROJECT, token, "Add the receipts table", [table("c-3", "receipts", "amount")]);

    await page.getByTestId("history-undo").click();
    const card = page.getByTestId("history-conflict");
    await expect(card).toContainText("This change wasn't undone.", { timeout: 15_000 });
    await expect(card).toContainText("Someone else changed the project at the same time.");
    await expect(card).toHaveAttribute("data-code", /^CONFLICT/);
    await expect(card.getByRole("button", { name: "Try again" })).toHaveCount(0);
    await expectAxeClean(page);
    await expectNoTells(page);

    // Review the latest change: the timeline is read again and the teammate's revision is shown, focused. Nothing is sent.
    hold = false;
    await card.getByRole("button", { name: "Review the latest change" }).click();
    await expect.poll(() => path(page), { timeout: 15_000 }).toBe(`/p/${CONFLICT_PROJECT}/history/3`);
    await expect(page.getByTestId("history-detail")).toHaveAttribute("data-revision", "3");
    await expect(page.getByTestId("history-detail-author")).toHaveText("Claude Desktop");
    await expect(page.getByTestId("history-detail-title")).toBeFocused();
    await expect(page.getByTestId("history-announcement")).toHaveText("Revision 3 is the latest change.");
    await expect(page.getByTestId("history-conflict")).toHaveCount(0);
    expect(reverts.map((body) => JSON.parse(body) as unknown)).toEqual([{ targetRevision: 1, baseRevision: 2 }]);

    // The teammate's revision survives: it is still the latest, and its table is in the project.
    const revisions = (await (await page.request.get(`/api/projects/${CONFLICT_PROJECT}/revisions?limit=5`)).json()) as {
      revisions: Array<{ revision: number; author: { client?: string } }>;
    };
    expect(revisions.revisions[0]).toMatchObject({ revision: 3, author: { client: "Claude Desktop" } });
    const state = (await (await page.request.get(`/api/projects/${CONFLICT_PROJECT}`)).json()) as { state: { entities: Array<{ name: string }> } };
    expect(state.state.entities.map((e) => e.name).sort()).toEqual(["customers", "invoices", "receipts"]);
  });

  test("the loading and error states; the empty history teaches", async ({ page }) => {
    test.setTimeout(150_000);
    await signIn(page, `/p/${PROJECT}/overview`);
    await seed(page);

    // Loading, then an error with Retry and Details, then the list.
    let release: () => void = () => undefined;
    const held = new Promise<void>((done) => (release = done));
    await page.route(REVISIONS, async (route) => {
      await held;
      await route.fulfill({ status: 503, json: { error: { code: "REQUEST_FAILED", message: "upstream timeout" } } });
    });
    await page.goto(`/p/${PROJECT}/history`);
    await expect(page.locator(`${VIEW} [data-slot="list"][data-state="loading"]`)).toBeVisible({ timeout: 15_000 });
    release();
    const error = page.locator(`${VIEW} [data-slot="list"][data-state="error"]`);
    await expect(error).toContainText("The server couldn't finish that just now. Try again in a moment.", { timeout: 15_000 });
    await expectNoTells(page);
    await page.unroute(REVISIONS);
    await error.getByRole("button", { name: "Try again" }).click();
    await expect(rows(page).first()).toBeVisible({ timeout: 15_000 });

    // Empty: the teaching empty state; with filters, a way to clear them.
    await page.goto(`/p/${EMPTY_PROJECT}/history`);
    const empty = page.locator(`${VIEW} [data-slot="empty-state"]`);
    await expect(empty).toContainText("Every change to your app and every deploy shows here.", { timeout: 15_000 });
    await expectAxeClean(page);
    await expectNoTells(page);
    await page.goto(`/p/${PROJECT}/history?type=deploys&since=24h`);
    await page.unroute(ACTIVITY);
    await page.route(ACTIVITY, (route) => route.fulfill({ json: { project: PROJECT, events: [], total: 0, filters: {} } }));
    // Story 12.15: the Deploys type keeps approval decisions too; none here.
    await page.route(`**/api/projects/${PROJECT}/approvals*`, (route) => route.fulfill({ json: { approvals: [] } }));
    await page.reload();
    await expect(empty).toContainText("Nothing in the history matches these filters.", { timeout: 15_000 });
    await empty.getByRole("button", { name: "Clear filters" }).click();
    await expect.poll(() => new URL(page.url()).search).toBe("");
    await expect(rows(page).first()).toBeVisible();
  });

  test("a viewer sees Revert and Undo disabled with the reason, and retention per its gate; a builder saves retention", async ({ page, browser }) => {
    test.setTimeout(150_000);
    await signIn(page, `/p/${PROJECT}/overview`);
    await seed(page);

    // A builder saves the retention settings, moved unchanged to Settings (story 11.17): History's old retention link
    // opens Settings' Data retention section.
    await page.goto(`/p/${PROJECT}/history?tab=retention`);
    await expect.poll(() => `${path(page)}?${new URL(page.url()).searchParams}`).toBe(`/p/${PROJECT}/settings?section=retention`);
    const panel = page.getByTestId("retention-settings-panel");
    await expect(panel).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("retention-run-days-input").fill("30");
    await page.getByTestId("retention-settings-save-button").click();
    await expect(page.getByTestId("retention-save-status")).toHaveText("Retention and redaction settings saved.", { timeout: 15_000 });
    await page.reload();
    await expect(page.getByTestId("retention-run-days-input")).toHaveValue("30", { timeout: 15_000 });
    await expectAxeClean(page, SETTINGS);
    await expectNoTells(page, SETTINGS);

    const viewerContext = await browser.newContext({ baseURL: "http://127.0.0.1:4173", extraHTTPHeaders: { origin: "http://127.0.0.1:4173" } });
    const viewer = await viewerContext.newPage();
    await signIn(viewer, `/p/${PROJECT}/history`, { email: "viewer@example.com", password: "viewerpass123" });
    await expect(rows(viewer).first()).toBeVisible({ timeout: 15_000 });
    const reason = "Viewers can't change this project. Ask an owner, admin or builder.";
    await rows(viewer).nth(0).click();
    await expect(viewer.getByTestId("history-undo")).toHaveAttribute("aria-disabled", "true");
    await expect(viewer.getByTestId("history-detail").getByText(reason).filter({ visible: true })).toHaveCount(1);
    await revisionRow(viewer, 1).click();
    await expect(viewer.getByTestId("history-revert")).toHaveAttribute("aria-disabled", "true", { timeout: 15_000 });
    await expect(viewer.getByTestId("history-detail").getByText(reason).filter({ visible: true })).toHaveCount(1);
    await expectAxeClean(viewer);
    await expectNoTells(viewer);

    // History has no retention tab now; its link opens Settings' Data retention.
    await expect(viewer.locator(VIEW).getByRole("tab", { name: "Data retention" })).toHaveCount(0);
    await viewer.getByTestId("history-retention-settings-link").click();
    await expect.poll(() => `${path(viewer)}?${new URL(viewer.url()).searchParams}`).toBe(`/p/${PROJECT}/settings?section=retention`);
    await expect(viewer.getByTestId("retention-run-days-input")).toBeDisabled({ timeout: 15_000 });
    await expect(viewer.getByTestId("retention-settings-save-button")).toHaveAttribute("aria-disabled", "true");
    await expect(
      viewer.getByTestId("retention-settings-panel").getByText("Viewers can't change data retention. Ask an owner, admin or builder.").first(),
    ).toBeVisible();
    await expectAxeClean(viewer, SETTINGS);
    await expectNoTells(viewer, SETTINGS);
    await viewerContext.close();
  });
});
