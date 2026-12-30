// Story 11.9 (epic R8): links into Monitor with the tab and filters already set. Three ways in, each landing on Monitor
// with the expected tab and filter in the URL:
//   - a failing workflow on Overview opens Runs filtered to its failed runs (status, workflow, since);
//   - a replayed run's Open in Monitor opens Logs filtered to the run (tab=logs, run);
//   - a Data wallet ledger entry's Logs link opens Logs filtered to the run (tab=logs, run).
// Every page on the way has no link to the old logs drawer (?drawer=logs), and an old ?drawer=logs URL still lands on
// Monitor's Logs tab with its filter (bookmarks keep working).
import { expect, studioTest } from "./studio-test.ts";
import type { APIRequestContext, Page, Route } from "@playwright/test";
import { holdAcmeCloudflareTokens, releaseAcmeCloudflareTokens } from "./acme-cloudflare-tokens.ts";
import { e2eAgentOpsWithReview, e2eDeployPreviewSandbox, e2eOwnerApi, e2eProjectToken } from "./project-token.ts";
import { currentProject, newProject, pickProject } from "./shell-helpers.ts";

const test = studioTest();

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByTestId("auth-email-input").fill("alice@example.com");
  await page.getByTestId("auth-password-input").fill("password12345");
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
}

const param = (page: Page, name: string) => new URL(page.url()).searchParams.get(name);
const path = (page: Page) => new URL(page.url()).pathname;

/** No link on the page opens the old logs drawer. */
async function noDrawerLogsLink(page: Page) {
  await expect(page.locator('a[href*="drawer=logs"]')).toHaveCount(0);
}

/** A webhook into a core.math divide (it fails on b = 0). */
const divideWorkflow = (id: string, name: string) => ({
  id,
  name,
  trigger: "core.webhook",
  nodes: [
    { id: "step_trigger", type: "core.webhook", label: "Webhook Trigger", data: { method: "post" } },
    { id: "step_divide", type: "core.math", label: "Split Amount", data: { operation: "div" } },
  ],
  edges: [{ id: "e1", source: "step_trigger", sourceHandle: "out", target: "step_divide", targetHandle: "in" }],
});

test.describe("Links into Monitor (story 11.9)", () => {
  // Acme's deploy tokens are shared: the Overview test revokes what it saved (see acme-cloudflare-tokens.ts).
  test.afterEach(releaseAcmeCloudflareTokens);

  test("a replayed run's Open in Monitor and a ledger entry's Logs link land on Logs filtered to the run; an old ?drawer=logs URL still does", async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    const project = `links-${Date.now().toString(36)}`;
    const workflow = "wf_links_ledger";
    const run = `run_links_${Date.now().toString(36)}`;

    // The project: the credit wallet (and the workspaces it needs) and a workflow whose real run a journal entry names.
    const seeded = await e2eAgentOpsWithReview(project, {
      summary: "Seed the Monitor links project",
      ops: [
        { opId: "ml-1", type: "enable_brick", brickId: "multi-workspace", config: {} },
        { opId: "ml-2", type: "enable_brick", brickId: "credit-wallet", config: {} },
        { opId: "ml-3", type: "add_workflow", workflow: divideWorkflow(workflow, "Ledger links flow") },
      ],
    });
    expect(seeded.status, JSON.stringify(seeded.body)).toBe(200);
    await e2eDeployPreviewSandbox(project);
    await runWorkflow(request, project, workflow, run);

    await signIn(page);
    await pickProject(page, project);
    // The ledger reads the project's preview sandbox D1.
    expect((await page.request.post(`/api/projects/${project}/sandbox/deploy`, { data: {} })).status()).toBe(200);
    // Nothing on the local stack writes a credit_ledger row with a run (as the system ledgers spec says), so the
    // ledger's answer is given in the data browser's shape, with one entry naming the real run. The run, its replay
    // and its logs are real.
    await page.route(`**/api/projects/${project}/environments/*/ledger?*`, async (route: Route) => {
      const workspaceId = new URL(route.request().url()).searchParams.get("workspaceId") ?? "ws_default";
      await route.fulfill({ json: ledgerAnswer(workspaceId, run) });
    });

    // Data: the wallet ledger's entry has its replay link and its Logs link; Logs opens Monitor's Logs on the run.
    await page.goto(`/p/${project}/data/wallet-ledger`);
    const logsLink = page.getByTestId("wallet-ledger-run-logs-led_links");
    await expect(logsLink).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("wallet-ledger-run-led_links")).toBeVisible();
    await noDrawerLogsLink(page);
    await expect(logsLink).toHaveAttribute("href", `/p/${project}/monitor?tab=logs&run=${run}`);
    await logsLink.click({ timeout: 15_000 });
    await expect.poll(() => path(page)).toBe(`/p/${project}/monitor`);
    await expect.poll(() => param(page, "tab")).toBe("logs");
    await expect.poll(() => param(page, "run")).toBe(run);
    await expect(page.getByTestId("structured-logs-panel")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("logs-filter-run")).toHaveValue(run);
    await noDrawerLogsLink(page);

    // Workflows: the replayed run's Open in Monitor (story 11.8) opens Logs on the run and its workflow.
    await page.goto(`/p/${project}/workflows/${workflow}?run=${run}`);
    await expect(page.getByTestId("run-replay-banner")).toBeVisible({ timeout: 15_000 });
    await noDrawerLogsLink(page);
    await page.getByTestId("replay-open-in-monitor").click({ timeout: 15_000 });
    await expect.poll(() => path(page)).toBe(`/p/${project}/monitor`);
    await expect.poll(() => param(page, "tab")).toBe("logs");
    await expect.poll(() => param(page, "run")).toBe(run);
    await expect.poll(() => param(page, "workflow")).toBe(workflow);
    await expect(page.getByTestId("logs-filter-run")).toHaveValue(run);
    await noDrawerLogsLink(page);

    // An old bookmark to the logs drawer still lands on Monitor's Logs tab, filtered to its run.
    await page.goto(`/p/${project}/workflows/${workflow}?drawer=logs&logRunId=${run}`);
    await expect.poll(() => path(page), { timeout: 15_000 }).toBe(`/p/${project}/monitor`);
    await expect.poll(() => param(page, "tab")).toBe("logs");
    await expect.poll(() => param(page, "run")).toBe(run);
    await expect(page.getByTestId("logs-filter-run")).toHaveValue(run);
  });

  test("a failing workflow on Overview lands on Monitor's Runs filtered to its failed runs", async ({ page }) => {
    test.setTimeout(240_000);
    await signIn(page);
    await newProject(page);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r0");
    const project = await currentProject(page);

    // Core-auth with its secret bound (so the project deploys) and a workflow, deployed to Preview; it fails twice and
    // succeeds once there.
    const seeded = await e2eOwnerApi(`/api/projects/${project}/ops`, {
      summary: "A deployable app with a workflow",
      ops: [
        { opId: "ml-auth", type: "enable_brick", brickId: "core-auth", config: { authProfile: "paid" } },
        { opId: "ml-identity", type: "set_identity", identity: "core-auth" },
        { opId: "ml-wf", type: "add_workflow", workflow: divideWorkflow("wf_links_billing", "Billing") },
      ],
    });
    expect(seeded.status, JSON.stringify(seeded.body)).toBeLessThan(300);
    const secret = await e2eOwnerApi(`/api/projects/${project}/secrets`, {
      ref: `sec_better_auth_secret_${project.replace(/-/g, "_")}`,
      kind: "brick_secret",
      label: "BETTER_AUTH_SECRET",
      appOrBrick: "core-auth",
      value: "e2e-story-11-9-auth-secret-0123456789abcdef",
      bindTarget: { targetKind: "brick", targetId: "core-auth", secretName: "BETTER_AUTH_SECRET" },
    });
    expect(secret.status, JSON.stringify(secret.body)).toBeLessThan(300);
    const orgs = (await e2eOwnerApi("/api/orgs", undefined, "GET")).body as { orgs?: Array<{ id: string; slug?: string }> };
    const acme = orgs.orgs?.find((o) => o.slug === "acme") ?? orgs.orgs?.[0];
    await holdAcmeCloudflareTokens();
    const saved = await e2eOwnerApi(`/api/orgs/${acme!.id}/cloudflare-tokens/verify-and-save`, {
      token: "cf_scoped_valid_token_e2e_story119_7341",
      accountName: "E2E Story 11.9 Account",
      projectId: project,
    });
    expect(saved.status, JSON.stringify(saved.body)).toBeLessThan(300);
    const deployed = await e2eOwnerApi(`/api/projects/${project}/environments/preview/deploy`, {});
    expect(deployed.status, JSON.stringify(deployed.body)).toBeLessThan(300);
    // A real run writes to the project's preview data store (story 11.25).
    await e2eDeployPreviewSandbox(project);
    const tag = project.replace(/-/g, "_");
    for (const [id, fails] of [
      ["ok", false],
      ["fail_1", true],
      ["fail_2", true],
    ] as const) {
      const res = await e2eOwnerApi(`/api/projects/${project}/workflows/wf_links_billing/runs`, {
        runId: `run_${tag}_${id}`,
        triggerType: "webhook",
        triggerPayload: { a: 300, b: fails ? 0 : 10 },
      });
      expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
      expect((res.body as { runStatus?: string }).runStatus).toBe(fails ? "failed" : "succeeded");
    }

    // Overview: Needs attention names Billing's failures and links to its failed runs in Monitor.
    await page.goto(`/p/${project}/overview`);
    const failing = page.getByTestId("overview-failing-wf_links_billing");
    await expect(failing).toContainText("Billing failed 2 times in the last 24 hours.", { timeout: 15_000 });
    await noDrawerLogsLink(page);
    const link = failing.getByRole("link", { name: "Show failed runs of Billing in Monitor" });
    await expect(link).toHaveAttribute("href", `/p/${project}/monitor?status=failed&workflow=wf_links_billing&since=24h`);
    await link.click({ timeout: 15_000 });
    await expect.poll(() => path(page)).toBe(`/p/${project}/monitor`);
    await expect.poll(() => param(page, "tab")).toBeNull();
    await expect.poll(() => param(page, "status")).toBe("failed");
    await expect.poll(() => param(page, "workflow")).toBe("wf_links_billing");
    await expect.poll(() => param(page, "since")).toBe("24h");
    await expect(page.getByTestId("view-monitor")).toHaveAttribute("data-tab", "runs", { timeout: 15_000 });
    const runs = page.getByTestId("monitor-runs");
    await expect(runs.locator("[data-slot=table-row]")).toHaveCount(2, { timeout: 15_000 });
    await expect(runs).not.toContainText("Succeeded");
    await noDrawerLogsLink(page);
  });
});

async function runWorkflow(request: APIRequestContext, project: string, workflow: string, runId: string) {
  const res = await request.post(`/api/projects/${project}/workflows/${workflow}/runs`, {
    headers: { authorization: `Bearer ${await e2eProjectToken(project)}`, "content-type": "application/json" },
    data: { runId, triggerType: "manual", triggerPayload: { a: 300, b: 10, workspaceId: "ws_links" } },
  });
  expect(res.ok(), await res.text()).toBe(true);
}

/** The wallet ledger's answer in the data browser's shape: one deduction made by the spec's run. */
function ledgerAnswer(workspaceId: string, runId: string) {
  return {
    ok: true,
    envName: "preview",
    readOnly: true,
    immutable: true,
    workspaceId,
    wallet: {
      balance: 7.5,
      balanceMilli: 7_500,
      currencyOrUnit: "credits",
      updatedAt: "2026-12-10T10:05:00Z",
      netChange30d: 7.5,
      netChange30dMilli: 7_500,
      netChangeLast30Days: 7.5,
      netChangeLast30DaysMilli: 7_500,
      entriesLast30Days: 1,
    },
    usageSummary: [],
    journalEntries: [
      {
        entryId: "led_links",
        workspaceId,
        delta: -2.5,
        deltaMilli: -2_500,
        balanceAfter: 7.5,
        balanceAfterMilli: 7_500,
        reason: "Ledger links flow run",
        idempotencyKey: `run:${runId}`,
        runId,
        nodeId: "step_divide",
        createdAt: "2026-12-10T10:05:00Z",
      },
    ],
    totalCount: 1,
    nextCursor: null,
  };
}
