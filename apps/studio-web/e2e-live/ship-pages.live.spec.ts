// Story 11.22, live: the ship pages end to end on a deployed Studio with the real (http) deploy client and the owner's
// Cloudflare token. Four parts, each its own Playwright run (each well under ten minutes); parts 2 to 4 read what part 1
// left in STUDIO_LIVE_SHIP_STATE (the owner's sign-in and the project, never the host or the token).
//
//   Part 1 and 2, the owner deploys:
//     - Deploys → Deploy opens the plan sheet for Preview with the honest checks, and deploys it.
//     - The upgrades list shows on Deploys.
//     - A change is deployed, then rolled back to v1 from the rollback sheet.
//   Part 3, Monitor:
//     - A run's replay on Workflows opens Monitor's Logs filtered to the run.
//     - Monitor shows Preview's health, runs and logs.
//   Part 4, the owner, then a viewer:
//     - Connections: a secret is added and the Cloudflare token re-checked.
//     - Agents: an agent connects and the live check turns; its deploy scope goes off; it is revoked.
//     - Settings: a member's role changes to Viewer and the project is renamed.
//     - Connected apps opens.
//     - The viewer can open no deploy, rollback or connect sheet.
//   Axe (wcag2a/aa, wcag21a/aa; serious and critical) runs on every ship page.
//
//   STUDIO_LIVE_URL=<url> STUDIO_LIVE_CF_TOKEN=... STUDIO_LIVE_CF_ACCOUNT=... STUDIO_LIVE_SHIP_RESULT=<file> \
//   STUDIO_LIVE_SHIP_STATE=<file> npx playwright test --project live --workers=1 \
//     apps/studio-web/e2e-live/ship-pages.live.spec.ts --grep "part 1:"     (then "part 2:" to "part 4:")
//
// Each check is appended to STUDIO_LIVE_SHIP_RESULT as it passes, so a killed run still leaves its results. The deploy
// and rollback responses' x-px-measure header (the live harness's counting entry, when there is one) is recorded with
// them. No wait is on "networkidle" (the project socket keeps the network busy), and every wait is capped.
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import type { Browser, Page, Response } from "@playwright/test";
import { INVOICE_FLOW_BLUEPRINT } from "../../../test/support/blueprints.ts";
import { newProject } from "../e2e/shell-helpers.ts";
import { retryWhenUnreachable } from "./session-retry.ts";

const liveUrl = process.env.STUDIO_LIVE_URL;
const cfToken = process.env.STUDIO_LIVE_CF_TOKEN ?? "";
const cfAccount = process.env.STUDIO_LIVE_CF_ACCOUNT ?? "";
const resultFile = process.env.STUDIO_LIVE_SHIP_RESULT;
const stateFile = process.env.STUDIO_LIVE_SHIP_STATE;

test.skip(!liveUrl, "STUDIO_LIVE_URL is not set");
test.use({ baseURL: liveUrl, extraHTTPHeaders: {}, viewport: { width: 1440, height: 900 } });

/** The live proof's blueprint (scripts/live-studio-deploy.ts liveProofOps): the invoice flow, oidc-verify, a debit workflow. */
const GRAPH_ID = "wf-debit";
function liveProofOps(): Array<Record<string, unknown>> {
  return [
    ...INVOICE_FLOW_BLUEPRINT.bricks.map((brickId, i) => ({ opId: `op_brick_${i}`, type: "enable_brick", brickId, config: {} })),
    { opId: "op_brick_auth", type: "enable_brick", brickId: "oidc-verify", config: {} },
    { opId: "op_identity", type: "set_identity", identity: "oidc-verify" },
    ...INVOICE_FLOW_BLUEPRINT.entities.map((entity, i) => ({
      opId: `op_entity_${i}`,
      type: "add_entity",
      entity: { ...entity, fields: entity.fields.map((f) => ({ ...f })) },
    })),
    {
      opId: "op_graph",
      type: "add_workflow",
      workflow: {
        id: GRAPH_ID,
        name: "Debit on manual trigger",
        nodes: [
          { id: "trigger", type: "trigger.manual", label: "Manual", data: {} },
          { id: "debit", type: "credit-wallet.debit", label: "Debit", data: { amount: 5 } },
        ],
        edges: [{ id: "e1", source: "trigger", target: "debit", sourceHandle: "out", targetHandle: "in" }],
      },
    },
  ];
}

/** One line per passed check, written at once (JSON lines). */
function record(check: string, detail: Record<string, unknown> = {}) {
  if (!resultFile) return;
  // No host in the record: a workers.dev address (an error message can carry one) is written as <host>.
  const line = JSON.stringify({ at: new Date().toISOString(), check, ...detail }).replace(/[a-z0-9-]+(\.[a-z0-9-]+)*\.workers\.dev/g, "<host>");
  appendFileSync(resultFile, `${line}\n`);
}

interface ShipState {
  owner: { name: string; email: string; password: string };
  project: string;
  orgId: string;
  first?: string;
}

/** Part 1's state, for the parts after it. */
function readState(): ShipState {
  return JSON.parse(readFileSync(stateFile!, "utf8")) as ShipState;
}

async function signUp(page: Page, name: string, email: string, password: string, query = "") {
  retryWhenUnreachable(page);
  await page.goto(`/${query}`);
  await expect(page.getByTestId("auth-screen")).toBeVisible({ timeout: 120_000 });
  await page.getByTestId("auth-tab-signup").click();
  await page.getByTestId("auth-name-input").fill(name);
  await page.getByTestId("auth-email-input").fill(email);
  await page.getByTestId("auth-password-input").fill(password);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 120_000 });
}

async function signIn(page: Page, email: string, password: string) {
  retryWhenUnreachable(page);
  await page.goto("/");
  await expect(page.getByTestId("auth-screen")).toBeVisible({ timeout: 120_000 });
  await page.getByTestId("auth-email-input").fill(email);
  await page.getByTestId("auth-password-input").fill(password);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 120_000 });
}

/** Axe on one ship page (or sheet): no serious or critical violation. */
async function axe(page: Page, page_: string, include: string) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const result = await new AxeBuilder({ page }).include(include).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const serious = result.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id);
  expect(serious, `axe on ${page_}`).toEqual([]);
  record(`axe ${page_}`, { serious: serious.length, passes: result.passes.length });
}

/** The x-px-measure header of a response, when the live harness's counting entry sets one. */
function measureOf(res: Response): unknown {
  const raw = res.headers()["x-px-measure"];
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function api(page: Page, method: "GET" | "POST" | "PATCH", path: string, data?: unknown) {
  const origin = new URL(liveUrl!).origin;
  const res = await page.request.fetch(path, { method, headers: { origin }, ...(data !== undefined ? { data } : {}), timeout: 60_000 });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = { text: text.slice(0, 200) };
  }
  return { status: res.status(), body };
}

/** Deploys → Deploy (top bar) → the plan sheet → Deploy; returns the revision Preview runs and the measured request. */
async function deployFromSheet(page: Page, project: string, label: string): Promise<string> {
  await page.goto(`/p/${project}/deploys`);
  await expect(page.getByTestId("view-deploys")).toHaveAttribute("data-state", "ready", { timeout: 120_000 });
  await page.getByTestId("deploy-button").click();
  const sheet = page.getByTestId("deploy-plan-sheet");
  await expect(sheet).toHaveAttribute("data-env", "preview", { timeout: 90_000 });
  await expect(sheet).toHaveAttribute("data-state", "ready", { timeout: 90_000 });
  await expect(page.getByRole("dialog", { name: "Deploy to Preview" })).toBeVisible();
  const counts = page.getByTestId("deploy-plan-counts");
  await expect(counts).toContainText("Will create");
  await expect(counts).toContainText("Will change");
  await expect(counts).toContainText("Will remove");
  // The token line: the real token's last check, never a fixed "4/4".
  const token = page.getByTestId("deploy-plan-token-line");
  await expect(token).toContainText("works.", { timeout: 90_000 });
  await expect(token).toContainText(/Last checked (just now|\d+ min ago)/);
  await expect(page.locator("body")).not.toContainText("4/4");
  const reason = page.getByTestId("deploy-plan-reason");
  // When the plan waits on a check, the record says which (the check rows' words, no values).
  const waiting = await reason
    .textContent({ timeout: 90_000 })
    .then((t) => !/^Deploys revision r\d+ to Preview\.$/.test(t ?? ""))
    .catch(() => true);
  if (waiting)
    record(`plan sheet ${label} waits`, {
      reason: await reason.textContent().catch(() => null),
      checks: (await page.locator("[data-testid^=deploy-plan-check-]").allTextContents()).map((t) => t.replace(/\s+/g, " ").trim().slice(0, 160)),
    });
  await expect(reason).toHaveText(/^Deploys revision r\d+ to Preview\.$/, { timeout: 90_000 });
  await expect(page.getByTestId("deploy-plan-deploy")).toBeEnabled();
  record(`plan sheet ${label}`, { counts: (await counts.textContent())?.replace(/\s+/g, " ").trim() ?? "", reason: await reason.textContent() });
  if (label === "first") await axe(page, "deploy plan sheet", "[data-testid=deploy-plan-sheet]");

  const deployed = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname.endsWith("/environments/preview/deploy"), {
    timeout: 240_000,
  });
  await page.getByTestId("deploy-plan-deploy").click();
  const res = await deployed;
  const body = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    action?: string;
    mutatingCallCount?: number;
    error?: { code?: string; message?: string };
  };
  record(`deploy request ${label}`, {
    status: res.status(),
    ok: body.ok ?? null,
    action: body.action ?? null,
    mutatingCallCount: body.mutatingCallCount ?? null,
    error: body.error ? { code: body.error.code, message: String(body.error.message ?? "").slice(0, 300) } : null,
    measure: measureOf(res),
  });
  expect(res.status(), `deploy ${label}: ${body.error?.code ?? ""} ${body.error?.message ?? ""}`).toBe(200);
  const progress = page.getByTestId("deploy-plan-progress");
  await expect(sheet).toHaveAttribute("data-state", "deployed", { timeout: 120_000 });
  await expect(progress).toContainText(/Preview now runs revision r\d+\./);
  const revision = (await progress.textContent())!.match(/Preview now runs revision (r\d+)\./)![1]!;
  await page.getByTestId("deploy-plan-cancel").click();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId("deploys-env-revision-preview")).toHaveText(revision, { timeout: 90_000 });
  record(`deployed ${label}`, { revision });
  return revision;
}

test("part 1: the owner deploys Preview from the plan sheet and sees the upgrades", async ({ page }) => {
  test.skip(!cfToken || !cfAccount || !stateFile, "needs STUDIO_LIVE_CF_TOKEN, STUDIO_LIVE_CF_ACCOUNT and STUDIO_LIVE_SHIP_STATE");
  test.setTimeout(540_000);
  const suffix = randomBytes(4).toString("hex");
  const owner = { name: "Ship Owner", email: `ship-owner-${suffix}@tangebricks.test`, password: `pw-${randomBytes(12).toString("hex")}` };

  // The project's name comes in the URL (?newProject=), as a new project from the switcher takes it. Its deployed resources
  // are named px-<project>-<env>-*, so a live run names it inside its test prefix (STUDIO_LIVE_SHIP_PROJECT).
  const project = process.env.STUDIO_LIVE_SHIP_PROJECT ?? `tangebricks-test-${suffix}`;
  await signUp(page, owner.name, owner.email, owner.password, `?newProject=${project}`);
  await newProject(page);
  await expect(page.getByTestId("project-switcher")).toHaveAttribute("data-project", project, { timeout: 120_000 });
  const orgs = (await api(page, "GET", "/api/orgs")).body as { orgs?: Array<{ id: string }> };
  const orgId = orgs.orgs![0]!.id;
  const state: ShipState = { owner, project, orgId };
  writeFileSync(stateFile!, JSON.stringify(state));
  record("signed up and made a project");

  // The app (the live proof's blueprint) and the owner's real Cloudflare token for this project.
  const ops = await api(page, "POST", `/api/projects/${project}/ops`, { summary: "Ship pages live", ops: liveProofOps() });
  expect(ops.status, JSON.stringify(ops.body).slice(0, 300)).toBe(200);
  const saved = await api(page, "POST", `/api/orgs/${orgId}/cloudflare-tokens/verify-and-save`, { token: cfToken, accountId: cfAccount, projectId: project });
  expect(saved.status, String((saved.body.error as { code?: string } | undefined)?.code ?? "")).toBe(201);
  record("blueprint and token", { verification: (saved.body.verification as { status?: string } | undefined)?.status ?? null });

  // 1. Deploys → plan sheet → Deploy, with the honest checks.
  const first = await deployFromSheet(page, project, "first");
  await axe(page, "deploys", "[data-testid=view-deploys]");

  // 2. The upgrades list on Deploys.
  const upgrades = page.getByTestId("deploys-upgrades-preview");
  await expect(upgrades).toBeVisible({ timeout: 90_000 });
  await expect(upgrades).not.toContainText("couldn't");
  record("upgrades list", { text: (await upgrades.textContent())?.replace(/\s+/g, " ").trim().slice(0, 200) ?? "" });

  writeFileSync(stateFile!, JSON.stringify({ ...state, first }));
});

test("part 2: a changed app deploys again and rolls back to v1 from the rollback sheet", async ({ page }) => {
  test.skip(!stateFile || !existsSync(stateFile), "needs part 1's STUDIO_LIVE_SHIP_STATE");
  test.setTimeout(540_000);
  const { owner, project, first } = readState();
  if (!first) throw new Error("part 1 did not deploy");
  await signIn(page, owner.email, owner.password);

  // 3. A change and a second deploy, then roll back to v1 from the rollback sheet (code only).
  const change = await api(page, "POST", `/api/projects/${project}/ops`, {
    summary: "A second workflow",
    ops: [
      {
        opId: "ship-wf",
        type: "add_workflow",
        workflow: { id: "wf-ship-second", name: "Second flow", nodes: [{ id: "t", type: "trigger.manual", label: "Manual", data: {} }], edges: [] },
      },
    ],
  });
  expect(change.status).toBe(200);
  const second = await deployFromSheet(page, project, "second");
  expect(second).not.toBe(first);
  const history = page.getByTestId("deploys-history");
  await expect(history.locator("[data-slot=table-row]")).toHaveCount(2, { timeout: 90_000 });
  await history.getByRole("button", { name: `More actions for v1, ${first}` }).click();
  await page.getByRole("menuitem", { name: "Roll back to this" }).click();
  const sheet = page.getByRole("dialog", { name: "Roll back Preview" });
  await expect(sheet).toBeVisible({ timeout: 90_000 });
  await expect(sheet.getByTestId("rollback-target-summary")).toContainText(`v1 · ${first}`);
  await expect(sheet.getByTestId("rollback-worker-diff-card")).toBeVisible({ timeout: 120_000 });
  const confirm = sheet.getByTestId("confirm-rollback-button");
  await expect(confirm).toBeEnabled({ timeout: 120_000 });
  record("rollback sheet", { worker: (await sheet.getByTestId("rollback-worker-diff-card").textContent())?.replace(/\s+/g, " ").trim().slice(0, 200) ?? "" });
  await axe(page, "rollback sheet", "[role=dialog]");
  const rolled = page.waitForResponse(
    (r) =>
      r.request().method() === "POST" &&
      new URL(r.url()).pathname.endsWith("/environments/preview/rollback") &&
      !(r.request().postData() ?? "").includes('"dryRun":true'),
    { timeout: 240_000 },
  );
  await confirm.click();
  const rollbackRes = await rolled;
  const rollbackBody = (await rollbackRes.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
  record("rollback request", {
    status: rollbackRes.status(),
    error: rollbackBody.error ? { code: rollbackBody.error.code, message: String(rollbackBody.error.message ?? "").slice(0, 300) } : null,
    measure: measureOf(rollbackRes),
  });
  await expect(sheet.getByTestId("rollback-success-banner")).toContainText(`Rolled back to ${first}.`, { timeout: 120_000 });
  await sheet.getByTestId("cancel-rollback-button").click();
  await expect(page.getByTestId("deploys-env-revision-preview")).toHaveText(first, { timeout: 90_000 });
  record("rolled back", { to: first });
});

test("part 3: a run's replay on Workflows opens Monitor filtered to it, and Monitor shows Preview's health, runs and logs", async ({ page }) => {
  test.skip(!stateFile || !existsSync(stateFile), "needs part 1's STUDIO_LIVE_SHIP_STATE");
  test.setTimeout(540_000);
  const state = readState();
  const { project } = state;
  const suffix = randomBytes(4).toString("hex");
  await signIn(page, state.owner.email, state.owner.password);

  // 4. A run of the workflow in Studio, its replay on Workflows, and Open in Monitor: Logs filtered to the run. A test run,
  // as Workflows' Run test sends it: since story 11.25 a real run in Studio needs a hosted sandbox preview, and this
  // project's Preview runs on the owner's Cloudflare (a real run there is the app's own, not Studio's).
  const runId = `run_ship_${suffix}`;
  const run = await api(page, "POST", `/api/projects/${project}/workflows/wf-ship-second/runs`, {
    runId,
    mode: "test",
    triggerType: "manual",
    triggerPayload: { workspaceId: `ws_ship_${suffix}`, userId: "ship-pages-live" },
  });
  expect(run.status, JSON.stringify(run.body).slice(0, 300)).toBeLessThan(300);
  record("workflow run", { status: run.status, runStatus: (run.body.status as string | undefined) ?? null });
  await page.goto(`/p/${project}/workflows/wf-ship-second?run=${runId}`);
  await expect(page.getByTestId("run-replay-banner")).toBeVisible({ timeout: 120_000 });
  await axe(page, "workflows", "main");
  await page.getByTestId("replay-open-in-monitor").click({ timeout: 90_000 });
  await expect.poll(() => new URL(page.url()).pathname, { timeout: 90_000 }).toBe(`/p/${project}/monitor`);
  await expect.poll(() => new URL(page.url()).searchParams.get("tab"), { timeout: 90_000 }).toBe("logs");
  await expect.poll(() => new URL(page.url()).searchParams.get("run"), { timeout: 90_000 }).toBe(runId);
  await expect(page.getByTestId("structured-logs-panel")).toBeVisible({ timeout: 90_000 });
  await expect(page.getByTestId("logs-filter-run")).toHaveValue(runId, { timeout: 90_000 });
  record("workflows to monitor", { tab: "logs", filteredToRun: true });

  // 5. Monitor for Preview: health, runs and logs.
  await page.goto(`/p/${project}/monitor?env=preview`);
  const view = page.getByTestId("view-monitor");
  await expect(view).toHaveAttribute("data-state", /^(ready|partial)$/, { timeout: 120_000 });
  await expect(page.getByTestId("monitor-cards").locator("[data-slot=health-card]")).toHaveCount(6, { timeout: 90_000 });
  const requests = (await page.getByTestId("monitor-card-value-requests").textContent())?.trim() ?? "";
  const partial = await page.getByTestId("monitor-partial").count();
  await axe(page, "monitor", "[data-testid=view-monitor]");
  await page.getByRole("tab", { name: "Runs" }).click();
  const runs = page.getByTestId("monitor-runs");
  await expect(runs).toBeVisible({ timeout: 90_000 });
  await expect.soft(runs).toContainText(runId, { timeout: 120_000 });
  // Read the Runs tab before leaving it: the Logs tab unmounts it.
  const runListed = (await runs.textContent({ timeout: 30_000 }))?.includes(runId) ?? false;
  await page.getByRole("tab", { name: "Logs" }).click();
  await expect(page.getByTestId("monitor-tab-panel-logs")).toBeVisible({ timeout: 90_000 });
  record("monitor", { cards: 6, requests, partialCallout: partial > 0, runListed, logsTab: true });
});

/** The viewer's account: signed up, invited by email, accepted; the owner then changes their role to Viewer. */
async function addViewer(owner: Page, browser: Browser, project: string): Promise<{ email: string; password: string }> {
  const suffix = randomBytes(4).toString("hex");
  const joiner = { name: "Vee Joiner", email: `ship-viewer-${suffix}@tangebricks.test`, password: `pw-${randomBytes(12).toString("hex")}` };
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const second = await context.newPage();
  await signUp(second, joiner.name, joiner.email, joiner.password);

  await owner.goto(`/p/${project}/settings?section=members`);
  const members = owner.getByTestId("settings-members");
  await expect(members).toHaveAttribute("data-state", "ready", { timeout: 120_000 });
  await axe(owner, "settings members", "[data-testid=view-settings]");
  await owner.getByRole("button", { name: "Add member" }).click();
  const sheet = owner.getByTestId("add-member-sheet");
  await sheet.getByTestId("add-member-email").fill(joiner.email);
  await owner.getByTestId("add-member-send").click();
  await expect(sheet).toHaveCount(0, { timeout: 90_000 });

  await second.reload();
  await expect(second.getByRole("button", { name: `Account: ${joiner.name}, 1 invite` })).toBeVisible({ timeout: 120_000 });
  await second.getByTestId("account-menu-trigger").click();
  await second
    .getByRole("menu")
    .getByText(/^Join /)
    .click();
  const invite = second.getByRole("dialog", { name: /^Join .*\?$/ });
  await invite.getByTestId("invite-accept").click();
  await expect(invite).toHaveCount(0, { timeout: 90_000 });
  await context.close();
  record("member invited and joined");

  await owner.reload();
  await expect(members).toHaveAttribute("data-state", "ready", { timeout: 120_000 });
  const row = owner.locator("[data-slot=table-row]").filter({ hasText: joiner.name });
  await expect(row).toBeVisible({ timeout: 90_000 });
  await owner.getByRole("button", { name: `More actions for member ${joiner.name}` }).click();
  await owner.getByRole("menuitem", { name: /^Change role/ }).click();
  const roleDialog = owner.getByRole("dialog", { name: `Change ${joiner.name}'s role` });
  await roleDialog.getByRole("combobox").click();
  await owner.getByRole("option", { name: /^Viewer/ }).click();
  await roleDialog.getByTestId("role-dialog-save").click();
  // The joiner's name has no role word in it, and the change is read back after a reload: a save still in flight when
  // the page moves on is cancelled, and the member would stay a builder (live run 1 on the Paid account).
  await expect(roleDialog).toHaveCount(0, { timeout: 90_000 });
  await expect(row).toContainText("Viewer", { timeout: 90_000 });
  await owner.reload();
  await expect(members).toHaveAttribute("data-state", "ready", { timeout: 120_000 });
  await expect(row).toContainText("Viewer", { timeout: 90_000 });
  await expect(row).not.toContainText("Builder");
  record("member role changed", { to: "Viewer" });
  return joiner;
}

test("part 4: Connections, Agents, Settings and Connected apps as the owner, and what a viewer cannot open", async ({ page, browser, context }) => {
  test.skip(!stateFile || !existsSync(stateFile), "needs part 1's STUDIO_LIVE_SHIP_STATE");
  test.setTimeout(540_000);
  const state = readState();
  const { project } = state;
  await signIn(page, state.owner.email, state.owner.password);

  // 1. Connections: add a secret, then re-check the Cloudflare token.
  await page.goto(`/p/${project}/connections`);
  await expect(page.getByTestId("view-connections")).toBeVisible({ timeout: 120_000 });
  await expect(page.getByTestId("cloudflare-account")).toHaveAttribute("data-state", "connected", { timeout: 120_000 });
  await page.getByTestId("add-secret-button").click();
  await expect(page.getByTestId("secret-sheet")).toBeAttached();
  await page.getByTestId("secret-label-input").fill("Ship pages check");
  await expect(page.getByTestId("secret-handle-input")).toHaveValue("sec_ship_pages_check");
  await page.getByTestId("secret-app-input").fill("credit-wallet");
  await page.getByTestId("secret-value-input").fill(`live_${randomBytes(16).toString("hex")}`);
  await page.getByTestId("secret-sheet-submit").click();
  await expect(page.getByTestId("secret-sheet")).toHaveCount(0, { timeout: 90_000 });
  await expect(page.getByTestId("secret-row-sec_ship_pages_check")).toBeVisible({ timeout: 90_000 });
  record("secret added");
  await page.getByTestId("cloudflare-recheck-button").click();
  await expect(page.getByTestId("cloudflare-recheck-error")).toHaveCount(0);
  await expect(page.getByTestId("cloudflare-last-check")).toContainText("just now", { timeout: 120_000 });
  record("cloudflare token re-checked", { status: (await page.getByTestId("cloudflare-connection-status").textContent())?.trim() ?? "" });
  await axe(page, "connections", "[data-testid=view-connections]");

  // 2. Agents: connect one (deploy scope on), the live check turns on its first MCP call; deploy off; revoke.
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(liveUrl!).origin });
  await page.goto(`/p/${project}/agents?connect=1`);
  const connect = page.getByRole("dialog", { name: "Connect an agent" });
  await expect(connect).toBeVisible({ timeout: 120_000 });
  const body = connect.getByTestId("connect-agent-sheet");
  await expect(body).toHaveAttribute("data-step", "choose");
  await connect.getByTestId("connect-agent-scope-deploy").getByRole("checkbox").check();
  await axe(page, "agents connect sheet", "[role=dialog]");
  await connect.getByTestId("connect-agent-issue").click();
  await expect(body).toHaveAttribute("data-step", "waiting", { timeout: 90_000 });
  await expect(connect.getByTestId("connect-agent-check")).toContainText("Waiting for Claude Code to connect");
  await connect.getByTestId("connect-agent-copy-claude-code").click();
  const command = await page.evaluate(() => navigator.clipboard.readText());
  const token = /Bearer ([^"\s]+)"/.exec(command)?.[1] ?? "";
  expect(token.length).toBeGreaterThan(10);
  const mcp = await page.request.post("/mcp", {
    headers: { authorization: `Bearer ${token}` },
    data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_blueprint_summary", arguments: { project } } },
    timeout: 120_000,
  });
  expect(mcp.status()).toBe(200);
  await expect(connect.getByTestId("connect-agent-check")).toHaveAttribute("data-connected", "true", { timeout: 120_000 });
  await expect(connect.getByTestId("connect-agent-check")).toContainText("Claude Code is connected.");
  record("agent connected, live check turned");
  await connect.getByTestId("connect-agent-done").click();
  await expect(connect).toHaveCount(0, { timeout: 90_000 });
  const card = page.getByTestId("view-agents").locator("li").filter({ hasText: "Claude Code" });
  await expect(card).toContainText("Last seen", { timeout: 90_000 });
  const deploySwitch = card.getByRole("switch", { name: /^Deploy/ });
  await expect(deploySwitch).toBeChecked();
  await axe(page, "agents", "[data-testid=view-agents]");
  await deploySwitch.click();
  await page.getByRole("dialog", { name: "Stop Claude Code asking to deploy?" }).getByRole("button", { name: "Turn off deploy" }).click();
  await expect(deploySwitch).not.toBeChecked({ timeout: 90_000 });
  record("agent scopes changed", { deploy: false });
  await card.locator("[data-testid^=agent-revoke-]").click();
  await page.getByRole("dialog", { name: "Revoke Claude Code?" }).getByRole("button", { name: "Revoke Claude Code" }).click();
  await expect(card).toHaveCount(0, { timeout: 90_000 });
  const revoked = await page.request.post("/mcp", {
    headers: { authorization: `Bearer ${token}` },
    data: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_blueprint_summary", arguments: { project } } },
    timeout: 120_000,
  });
  expect(revoked.status()).toBe(401);
  record("agent revoked", { mcpAfter: revoked.status() });

  // 3. Settings: a member's role, then the project's name.
  const viewer = await addViewer(page, browser, project);
  await page.goto(`/p/${project}/settings?section=project`);
  await expect(page.getByTestId("settings-project")).toHaveAttribute("data-state", "ready", { timeout: 120_000 });
  const name = page.getByTestId("settings-project-name");
  await name.fill("Ship pages live");
  await name.press("Enter");
  await expect(page.getByTestId("project-switcher-name")).toHaveText("Ship pages live", { timeout: 90_000 });
  await page.reload();
  await expect(page.getByTestId("project-switcher-name")).toHaveText("Ship pages live", { timeout: 120_000 });
  record("project renamed");
  await axe(page, "settings project", "[data-testid=view-settings]");

  // 4. Connected apps.
  await page.goto(`/p/${project}/overview`);
  await page.getByTestId("sidebar-item-connected-apps").click({ timeout: 120_000 });
  const connected = page.getByTestId("view-connected");
  await expect(connected).toBeVisible({ timeout: 120_000 });
  await expect(connected).not.toHaveAttribute("data-state", "error");
  record("connected apps", { state: await connected.getAttribute("data-state") });
  await axe(page, "connected apps", "[data-testid=view-connected]");

  // 5. The viewer: no deploy sheet, no rollback, no connect sheet.
  const viewerContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const as = await viewerContext.newPage();
  await signIn(as, viewer.email, viewer.password);
  await as.goto(`/p/${project}/deploys`);
  await expect(as.getByTestId("view-deploys")).toHaveAttribute("data-state", "ready", { timeout: 120_000 });
  await expect(as.getByTestId("deploy-button")).toBeDisabled();
  await as
    .getByTestId("deploy-button")
    .click({ force: true, timeout: 5_000 })
    .catch(() => undefined);
  await expect(as.getByTestId("deploy-plan-sheet")).toHaveCount(0);
  const menus = as.getByTestId("deploys-history").getByRole("button", { name: /More actions/ });
  for (let i = 0; i < (await menus.count()); i += 1) {
    await menus.nth(i).click();
    await expect(as.getByRole("menuitem", { name: "Roll back to this" })).toHaveCount(0);
    await as.keyboard.press("Escape");
  }
  expect(await as.getByRole("button", { name: /Roll back/ }).count()).toBe(0);
  await expect(as.getByRole("dialog", { name: /^Roll back/ })).toHaveCount(0);
  await as.goto(`/p/${project}/agents?connect=1`);
  await expect(as.getByTestId("view-agents")).toBeVisible({ timeout: 120_000 });
  await expect(as.getByRole("dialog", { name: "Connect an agent" })).toHaveCount(0);
  await expect(as.getByTestId("agents-connect")).toBeDisabled();
  await viewerContext.close();
  record("viewer cannot open deploy, rollback or connect sheets");
});
