// Story 8.14, live: journeys J1 and J3 (desktop) end to end on a deployed Studio (one Worker serving studio-web's build
// with SPA fallback and the API, as in 8.11, 8.12 and 8.15).
//
// J1: a new user signs up, creates a project from the AI Credits SaaS template, opens Try your app, sends the sample
// request and gets a working JSON answer with the template's sample rows.
//
// J3: a coding agent (an MCP token, as inbox.live.spec.ts issues one) suggests "Add a low balance alert"; the user
// accepts it from the Inbox. The agent then asks to deploy that revision to production; Studio refuses it with
// APPROVAL_REQUIRED and the request reaches the Inbox tagged Risky, with the plan it is bound to. The user approves it
// there, the agent's retry deploys, and History shows the accepted change and the deploy in one timeline, with the
// suggestion, the acceptance, the approval and the deploy in its Audit log tab.
//
// A Worker-hosted Studio has no Worker bundler (a real deploy answers DEPLOY_BUNDLER_NOT_CONFIGURED), so J3's production
// deploy needs a Studio deployed with PX_DEPLOY_CLIENT=fake (PX_ENVIRONMENT=development): the approval gate, the plan and
// Studio's deploy record are real, the user's app goes to the in-memory control plane. Say so with
// STUDIO_LIVE_DEPLOY_CLIENT=fake; without it J3 is skipped. Runs only when STUDIO_LIVE_URL is set:
//
//   STUDIO_LIVE_URL=<url> STUDIO_LIVE_DEPLOY_CLIENT=fake npx playwright test --project live --workers=1 apps/studio-web/e2e-live/journeys.live.spec.ts
//
// Set STUDIO_LIVE_JOURNEYS_RESULT to a file path to have the run's observations written there as JSON (the host is not in
// it). The production build has no store hook, so every check reads the URL, the page and the API, as a visitor would.
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { newProject, pickTemplate } from "../e2e/shell-helpers.ts";
import { retrying, retryWhenUnreachable } from "./session-retry.ts";

const liveUrl = process.env.STUDIO_LIVE_URL;
const fakeDeployClient = process.env.STUDIO_LIVE_DEPLOY_CLIENT === "fake";

test.skip(!liveUrl, "STUDIO_LIVE_URL is not set");
// The local suite's Origin header is the local dev server's; the live host must see the browser's own.
test.use({ baseURL: liveUrl, extraHTTPHeaders: {} });
// A session check the server fails shows Retry (story 7.14 review); click it, as a visitor would.
test.beforeEach(({ page }) => {
  retryWhenUnreachable(page);
});

interface Row {
  row: string;
  result: string;
  ms: number;
}

/** Each journey's rows (with the time each took), written to STUDIO_LIVE_JOURNEYS_RESULT after the last test. */
const results: Record<string, { passed: boolean; ms: number; rows: Row[] }> = {};

function journal(journey: string) {
  const started = Date.now();
  let last = started;
  const entry = { passed: false, ms: 0, rows: [] as Row[] };
  results[journey] = entry;
  return {
    record(row: string, result: string) {
      const now = Date.now();
      entry.rows.push({ row, result, ms: now - last });
      last = now;
    },
    done() {
      entry.passed = true;
      entry.ms = Date.now() - started;
    },
  };
}

test.afterAll(() => {
  const resultPath = process.env.STUDIO_LIVE_JOURNEYS_RESULT;
  if (resultPath) writeFileSync(resultPath, `${JSON.stringify({ story: "8.14", journeys: results }, null, 2)}\n`);
});

const path = (page: Page) => new URL(page.url()).pathname;

async function expectPath(page: Page, want: string) {
  await expect
    .poll(
      retrying(page, () => path(page)),
      { timeout: 30_000 },
    )
    .toBe(want);
}

/** Signs a new person up in the browser and opens a new empty project (`?newProject=`), as Overview's empty state. */
async function signUpWithNewProject(page: Page, name: string, project: string) {
  await page.goto(`/?newProject=${project}`);
  await expect(page).toHaveURL(/\/sign-in\?redirect=/, { timeout: 30_000 });
  await page.getByTestId("auth-tab-signup").click();
  await page.getByTestId("auth-name-input").fill(name);
  await page.getByTestId("auth-email-input").fill(`${project}@example.com`);
  await page.getByTestId("auth-password-input").fill(`pw-${randomBytes(12).toString("hex")}`);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 30_000 });
  await newProject(page);
  await expectPath(page, `/p/${project}/overview`);
}

interface SampleAnswer {
  ok?: boolean;
  table?: string;
  rows?: Array<Record<string, unknown>>;
  truncated?: boolean;
}

test("J1 on the deployed Studio: a new user signs up, starts from the AI Credits SaaS template, tries the app and gets its sample rows", async ({ page }) => {
  test.setTimeout(300_000);
  const j1 = journal("J1");
  const project = `j1-${randomBytes(4).toString("hex")}`;

  await signUpWithNewProject(page, "Priya", project);
  await expect(page.locator('[data-testid="view-overview"]')).toHaveAttribute("data-state", "picker", { timeout: 30_000 });
  await expect(page.getByTestId("overview-templates")).toContainText("AI Credits SaaS");
  j1.record("sign up", "signed up in the browser; new empty project; Overview asks 'What are you building?' with the templates");

  await pickTemplate(page, "AI Credits SaaS");
  await expect(page.getByTestId("overview-status")).toHaveAttribute("data-next-action", "try", { timeout: 30_000 });
  j1.record("template", "picked AI Credits SaaS; Overview's next action is Try your app");

  // Try your app: the sandbox deploy, its steps, done.
  const deploys: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === `/api/projects/${project}/sandbox/deploy`) deploys.push(request.method());
  });
  // The deploy's answer can finish after the page already shows done (its steps arrive as frames), so it is awaited.
  const deployAnswer = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === `/api/projects/${project}/sandbox/deploy`, {
    timeout: 120_000,
  });
  await page.getByTestId("overview-next-action").click();
  const section = page.getByTestId("overview-try");
  await expect(section).toHaveAttribute("data-phase", "done", { timeout: 120_000 });
  const deployStatus = (await deployAnswer).status();
  expect(deployStatus).toBe(200);
  expect(deploys).toHaveLength(1);
  const steps = section.locator('[data-slot="progress-steps"] > ol > li');
  const stepStates = await steps.evaluateAll((items) => items.map((li) => li.getAttribute("data-state")));
  expect(stepStates.length).toBeGreaterThan(0);
  expect(stepStates.every((s) => s === "done")).toBe(true);
  const sampleStep = steps.filter({ hasText: "Add sample data" });
  await expect(sampleStep).toHaveCount(1);
  const sampleSentence = ((await sampleStep.textContent()) ?? "").match(/Added \d+ sample rows to sample_usage_entries\./)?.[0] ?? "";
  expect(sampleSentence).toMatch(/^Added \d+ sample rows to sample_usage_entries\.$/);
  const line = (await page.getByTestId("try-line").textContent()) ?? "";
  j1.record(
    "Try your app",
    `pressed once (${deploys.length} POST /sandbox/deploy, ${deployStatus}); ${stepStates.length} steps all done; "${sampleSentence}"; "${line}"`,
  );

  // Send request: a working JSON answer with the sample rows.
  const samplePath = `/api/projects/${project}/sandbox/app/data/sample_usage_entries`;
  expect((await section.locator('[data-slot="sample-request"]').textContent()) ?? "").toBe(`GET ${new URL(samplePath, liveUrl).href}`);
  const answered = page.waitForResponse((r) => new URL(r.url()).pathname === samplePath && r.request().method() === "GET", { timeout: 30_000 });
  await section.getByTestId("try-send-request").click();
  const fromPage = await answered;
  expect(fromPage.status()).toBe(200);
  expect(fromPage.headers()["content-type"]).toContain("application/json");
  const answer = (await fromPage.json()) as SampleAnswer;
  const response = section.getByTestId("try-response");
  await expect(response).toHaveAttribute("data-status", "200", { timeout: 30_000 });
  await expect(response).toContainText('"table": "ent_sample_usage_entries"');
  expect(answer).toMatchObject({ ok: true, table: "ent_sample_usage_entries", truncated: false });
  expect(answer.rows).toHaveLength(Number(sampleSentence.match(/\d+/)?.[0]));
  for (const row of answer.rows ?? []) expect(String(row.title)).toMatch(/credits/);
  const people = [...new Set((answer.rows ?? []).map((r) => String(r.title).split(/ (?:bought|used)|'s /)[0]))].sort();
  expect(people.length).toBeGreaterThanOrEqual(3);
  j1.record(
    "sample request",
    `shown as "GET <studio>${samplePath.replace(project, "<project>")}"; Send request -> ${fromPage.status()} application/json, ${answer.rows?.length} sample rows (people: ${people.join(", ")}), shown in the page as 200`,
  );
  j1.done();
});

/** One MCP tools/call as the agent; the tool's JSON answer and whether it is an error. */
async function mcpCall(page: Page, token: string, name: string, args: Record<string, unknown>) {
  const res = await page.request.post("/mcp", {
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-mcp-client-id": "agent:claude-code",
      "x-mcp-client-name": "Claude Code",
    },
    data: { jsonrpc: "2.0", id: Date.now(), method: "tools/call", params: { name, arguments: args } },
  });
  expect(res.status(), await res.text()).toBe(200);
  const rpc = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
  const text = rpc.result.content[0]?.text ?? "{}";
  return { isError: rpc.result.isError === true, json: JSON.parse(text) as Record<string, any>, text };
}

test("J3 on the deployed Studio: the agent's suggestion is accepted in the Inbox, its risky production deploy is approved from the bound plan, and History shows it all", async ({
  page,
}) => {
  test.skip(!fakeDeployClient, "J3 needs a Studio deployed with PX_DEPLOY_CLIENT=fake (STUDIO_LIVE_DEPLOY_CLIENT=fake): a Worker-hosted Studio has no bundler");
  test.setTimeout(300_000);
  const j3 = journal("J3");
  const project = `j3-${randomBytes(4).toString("hex")}`;
  const origin = new URL(liveUrl!).origin;
  const VIEW = '[data-testid="view-inbox"]';

  await signUpWithNewProject(page, "Arjun", project);

  // Arjun's small app: Better Auth sign-in (production refuses stub identity) and a credits workflow; its auth secret
  // bound (production never generates one); his Cloudflare account connected; Claude Code given a project token.
  const seed = await page.request.post(`/api/projects/${project}/ops`, {
    headers: { origin },
    data: {
      summary: "Start Arjun's app",
      ops: [
        { opId: "j3-auth", type: "enable_brick", brickId: "core-auth", config: { authProfile: "paid" } },
        { opId: "j3-identity", type: "set_identity", identity: "core-auth" },
        {
          opId: "j3-wf",
          type: "add_workflow",
          workflow: {
            id: "wf-credits",
            name: "Credit balance",
            nodes: [
              { id: "node-trigger", type: "trigger.manual", label: "Manual Trigger", data: {} },
              { id: "node-balance", type: "transform.pick", label: "Pick the balance", data: { path: "balance" } },
            ],
            edges: [{ id: "edge-1", source: "node-trigger", target: "node-balance", sourceHandle: "out", targetHandle: "in" }],
          },
        },
      ],
    },
  });
  expect(seed.ok(), await seed.text()).toBe(true);
  const secret = await page.request.post(`/api/projects/${project}/secrets`, {
    headers: { origin },
    data: {
      // Connection refs are per project, so the deploy plan's default ref (sec_better_auth_secret) would work too; the
      // run-specific ref just keeps each run's secret easy to tell apart.
      ref: `sec_better_auth_secret_${project.replace(/-/g, "_")}`,
      kind: "brick_secret",
      label: "BETTER_AUTH_SECRET",
      appOrBrick: "core-auth",
      value: randomBytes(32).toString("base64url"),
      bindTarget: { targetKind: "brick", targetId: "core-auth", secretName: "BETTER_AUTH_SECRET" },
    },
  });
  expect(secret.ok(), await secret.text()).toBe(true);
  const orgs = ((await (await page.request.get("/api/orgs")).json()) as { orgs: Array<{ id: string }> }).orgs;
  const org = orgs[0]!.id;
  // The in-memory control plane takes a token by its spelling; no real Cloudflare token goes near this Studio.
  const connected = await page.request.post(`/api/orgs/${org}/cloudflare-tokens/verify-and-save`, {
    headers: { origin },
    data: { token: `cf_scoped_valid_token_j3_${randomBytes(6).toString("hex")}`, accountName: "Arjun's account", projectId: project },
  });
  expect(connected.status(), await connected.text()).toBeLessThan(300);
  const issued = await page.request.post(`/api/orgs/${org}/mcp-tokens`, {
    headers: { origin },
    data: { clientName: "Claude Code", projectId: project, scopes: ["read", "edit", "deploy"] },
  });
  expect(issued.status(), await issued.text()).toBe(201);
  const token = ((await issued.json()) as { token: string }).token;
  const startRevision = ((await (await page.request.get(`/api/projects/${project}`)).json()) as { revision: number }).revision;
  j3.record(
    "setup",
    `signed up in the browser; new project with core-auth (identity core-auth), a credits workflow and BETTER_AUTH_SECRET bound (r${startRevision}); Cloudflare connected (in-memory control plane); Claude Code given a project token (read, edit, deploy)`,
  );

  // The Inbox is open when the agent suggests a change: it arrives without a reload.
  await page.getByTestId("sidebar-item-inbox").click();
  await expectPath(page, `/p/${project}/inbox`);
  await expect(page.locator(`${VIEW} [data-slot="empty-state"]`)).toBeVisible({ timeout: 30_000 });
  const navigations: string[] = [];
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) navigations.push(frame.url());
  });
  const suggested = await mcpCall(page, token, "apply_ops", {
    project,
    baseRev: startRevision,
    mode: "propose",
    summary: "Add a low balance alert",
    ops: [
      {
        opId: "j3-alert",
        type: "add_node",
        workflowId: "wf-credits",
        node: { id: "node-alert", type: "transform.pick", label: "Low balance alert", data: { path: "balance.low" } },
      },
      {
        opId: "j3-alert-edge",
        type: "connect_edges",
        workflowId: "wf-credits",
        edges: [{ id: "edge-2", source: "node-balance", target: "node-alert", sourceHandle: "out", targetHandle: "in" }],
      },
    ],
  });
  expect(suggested.isError, suggested.text).toBe(false);
  const proposalId = String(suggested.json.proposalId);
  const suggestion = page.locator(VIEW).getByRole("option").filter({ hasText: "Add a low balance alert" });
  await expect(suggestion).toHaveCount(1, { timeout: 30_000 });
  await expect(suggestion).toContainText("Claude Code");
  await expect(suggestion).toContainText("2 changes");
  expect(navigations).toEqual([]);
  j3.record("suggestion", `MCP apply_ops mode=propose "Add a low balance alert" (2 changes) -> its row appeared in the open Inbox with no reload`);

  // Accept it from the Inbox.
  await suggestion.click();
  await expectPath(page, `/p/${project}/inbox/${proposalId}`);
  const detail = page.getByTestId("inbox-detail");
  await expect(detail).toHaveAttribute("data-status", "pending");
  await page.getByTestId("inbox-accept-all").click();
  await expect(detail).toHaveAttribute("data-status", "accepted", { timeout: 30_000 });
  await expect(page.getByTestId("inbox-detail-outcome")).toContainText("Accepted");
  const accepted = (await (await page.request.get(`/api/projects/${project}`)).json()) as {
    revision: number;
    state: { workflows: Array<{ id: string; nodes: Array<{ id: string; label?: string }> }> };
  };
  expect(accepted.revision).toBe(startRevision + 1);
  expect(accepted.state.workflows.find((w) => w.id === "wf-credits")!.nodes.map((n) => n.id)).toContain("node-alert");
  j3.record("accept", `Accept all -> revision r${startRevision} -> r${accepted.revision} with the Low balance alert step; the item reads Accepted`);

  // The agent asks to deploy that revision to production: refused until a person approves.
  const asked = await mcpCall(page, token, "deploy_apply", { project, env: "production" });
  const askedError = (asked.json.error ?? {}) as { code?: string; approvalId?: string };
  expect(askedError.code, asked.text).toBe("APPROVAL_REQUIRED");
  const approvalId = String(askedError.approvalId);
  await page.goto(`/p/${project}/inbox`);
  const request = page.locator(VIEW).getByRole("option").filter({ hasText: "Approval request" });
  await expect(request).toHaveCount(1, { timeout: 30_000 });
  await expect(request).toContainText("Claude Code · Approval request");
  await expect(request).toContainText("Risky");
  j3.record(
    "deploy request",
    `MCP deploy_apply env=production -> APPROVAL_REQUIRED; the Inbox lists "${((await request.textContent()) ?? "").replace(/\s+/g, " ").trim()}"`,
  );

  // Open it: production, Risky with its reasons, the bound plan; approve.
  await request.click();
  await expectPath(page, `/p/${project}/inbox/${approvalId}`);
  const approval = page.getByTestId("approval-detail");
  await expect(approval).toHaveAttribute("data-status", "pending", { timeout: 30_000 });
  await expect(page.getByTestId("approval-fact-env")).toContainText(/production/i);
  await expect(page.getByTestId("approval-fact-risk")).toHaveAttribute("data-level", "risky");
  await expect(page.getByTestId("approval-fact-risk")).toContainText("Risky");
  const reasons = ((await page.getByTestId("approval-detail-risk").textContent()) ?? "").replace(/\s+/g, " ").trim();
  const plan = approval.getByRole("region", { name: "The plan this request is bound to" });
  await expect(plan).toBeVisible();
  const planText = ((await plan.textContent()) ?? "").replace(/\s+/g, " ").trim();
  expect(planText).toContain(`${accepted.revision}`);
  await page.getByTestId("approval-approve").click();
  await expect(approval).toHaveAttribute("data-status", "approved", { timeout: 30_000 });
  await expect(page.getByTestId("approval-detail-outcome")).toContainText("Approved");
  j3.record(
    "approve",
    `detail: ${await page.getByTestId("approval-detail-title").textContent()}; production; Risky ("${reasons}"); bound plan: "${planText.slice(0, 240)}"; Approve -> Approved`,
  );

  // The agent's retry runs the deploy with the approval.
  const deployed = await mcpCall(page, token, "deploy_apply", { project, env: "production", approvalId });
  expect(deployed.isError, deployed.text).toBe(false);
  expect(deployed.json.revision).toBe(accepted.revision);
  const deploymentId = String(deployed.json.deploymentId);
  j3.record("deploy", `MCP deploy_apply env=production with the approval -> ${deployed.json.status}, revision ${deployed.json.revision}`);

  // History: the accepted change and the deploy in one timeline; the audit log has the suggestion, the acceptance,
  // the approval and the deploy.
  await page.getByTestId("sidebar-item-history").click();
  await expectPath(page, `/p/${project}/history`);
  const timeline = page.locator('[data-testid="view-history"]').getByRole("listbox", { name: "Changes and deploys" });
  const deployRow = timeline.getByRole("option").filter({ hasText: `Deployed revision ${accepted.revision} to production` });
  await expect(deployRow).toHaveCount(1, { timeout: 30_000 });
  await expect(deployRow).toContainText("Deploy · Claude Code");
  const changeRow = timeline
    .getByRole("option")
    .filter({ hasText: `revision ${accepted.revision}` })
    .filter({ hasText: "Change" });
  await expect(changeRow).toHaveCount(1);
  const timelineRows = (await timeline.getByRole("option").allTextContents()).map((t) => t.replace(/\s+/g, " ").trim());
  expect(timelineRows.findIndex((t) => t.includes("Deployed revision"))).toBeLessThan(
    timelineRows.findIndex((t) => t.includes(`revision ${accepted.revision}`) && t.includes("Change")),
  );
  // The agent's deploy calls are not deploys of their own: the only deploy is the production one (story 8.14 fix).
  expect(
    timelineRows.filter((t) => t.includes("Deploy ·")),
    timelineRows.join(" | "),
  ).toHaveLength(1);
  expect(timelineRows[0], timelineRows.join(" | ")).toContain(`Deployed revision ${accepted.revision} to production`);
  await deployRow.click();
  await expect(page.getByTestId("history-detail")).toHaveAttribute("data-deploy-id", deploymentId, { timeout: 30_000 });
  j3.record(
    "History timeline",
    `newest first: ${timelineRows
      .slice(0, 3)
      .map((t) => `"${t}"`)
      .join(", ")}; the deploy row opens its detail`,
  );

  await page.locator('[data-testid="view-history"]').getByRole("tab", { name: "Audit log" }).click();
  const audit = page.getByTestId("history-audit");
  await expect(audit).toBeVisible({ timeout: 30_000 });
  const actionsSeen = async () =>
    (await audit.getByTestId("history-audit-entry").evaluateAll((els) => els.map((el) => el.getAttribute("data-action") ?? ""))).reverse();
  await expect.poll(async () => (await actionsSeen()).some((a) => a.startsWith("environment.deploy")), { timeout: 30_000 }).toBe(true);
  const actions = await actionsSeen();
  // The journey's actions, in the order they happened (the log lists the newest first).
  // (an agent's suggestion through MCP is logged as its apply_ops call)
  // (project.proposal.create is now written for agent suggestions too; inbox-risk-summaries.test.ts covers it)
  const journey = [
    "mcp.apply_ops",
    "project.proposal.accept",
    "project.approval.request",
    "project.approval.approve",
    "project.approval.consume",
    "environment.deploy",
  ];
  const at = journey.map((action) => actions.lastIndexOf(action));
  j3.record("History audit log", `oldest first: ${actions.join(", ")}`);
  expect(
    at.every((i) => i >= 0),
    actions.join(", "),
  ).toBe(true);
  expect(
    [...at].sort((a, b) => a - b),
    actions.join(", "),
  ).toEqual(at);
  const words = await Promise.all(
    journey.map(async (action) => ((await audit.locator(`[data-action="${action}"]`).first().textContent()) ?? "").replace(/\s+/g, " ").trim()),
  );
  j3.record("History audit words", words.map((w) => `"${w}"`).join(", "));
  // Each in plain words, not read out from its name (story 8.14 fix).
  for (const w of words) expect(w).not.toMatch(/Project proposal|Project approval|Mcp /);
  j3.done();
});
