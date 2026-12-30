// Story 10.11: the system ledgers on the Data page. On a project of the spec's own with the credit wallet brick, open the
// wallet ledger under "System ledgers": the balance and the journal, read-only with the lock and the reason in Preview
// and in Production, no edit action anywhere; follow an entry's run link to its replay; a ledger table opens read-only
// with the ledger's reason; axe passes. The data browser still refuses every ledger write (LEDGER_IMMUTABLE_READ_ONLY).
import AxeBuilder from "@axe-core/playwright";
import { expect, studioTest } from "./studio-test.ts";
import type { APIRequestContext, Page, Route } from "@playwright/test";
import { e2eAgentOpsWithReview, e2eDeployPreviewSandbox, e2eProjectToken } from "./project-token.ts";
import { pickProject } from "./shell-helpers.ts";
import { measureTells } from "./tells.ts";

const test = studioTest();

// A project of the spec's own (acme-saas is shared: earlier specs change its bricks and deploy its sandbox).
const PROJECT = `ledgers-${Date.now().toString(36)}`;
const WORKFLOW = "wf_ledger_e2e";
const RUN = `run_ledger_${Date.now().toString(36)}`;
const LOCK = "Read-only in every environment.";

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByTestId("auth-email-input").fill("alice@example.com");
  await page.getByTestId("auth-password-input").fill("password12345");
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
}

async function axeClean(page: Page, scope: string) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).include(scope).analyze();
  const serious = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(
    serious.map((v) => v.id),
    JSON.stringify(serious.map((v) => v.nodes.map((n) => [n.target, n.failureSummary]))),
  ).toEqual([]);
}

/** The project: the credit wallet (and the workspaces it needs) and a workflow whose run a journal entry names. */
async function seedProject(request: APIRequestContext) {
  const res = await e2eAgentOpsWithReview(PROJECT, {
    summary: "Seed the ledgers project",
    ops: [
      { opId: "led-1", type: "enable_brick", brickId: "multi-workspace", config: {} },
      { opId: "led-2", type: "enable_brick", brickId: "credit-wallet", config: {} },
      {
        opId: "led-3",
        type: "add_workflow",
        workflow: {
          id: WORKFLOW,
          name: "Ledger E2E Flow",
          trigger: "core.webhook",
          nodes: [
            { id: "step_trigger", type: "core.webhook", label: "Webhook Trigger", data: { method: "post" } },
            { id: "step_divide", type: "core.math", label: "Split Amount", data: { operation: "div" } },
          ],
          edges: [{ id: "e1", source: "step_trigger", sourceHandle: "out", target: "step_divide", targetHandle: "in" }],
        },
      },
    ],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  // Story 11.25: a real run writes to the project's preview data store, so the project's preview sandbox is deployed first.
  await e2eDeployPreviewSandbox(PROJECT);
  const run = await request.post(`/api/projects/${PROJECT}/workflows/${WORKFLOW}/runs`, {
    headers: { authorization: `Bearer ${await e2eProjectToken(PROJECT)}`, "content-type": "application/json" },
    data: { runId: RUN, triggerType: "manual", triggerPayload: { a: 300, b: 10, workspaceId: "ws_ledger" } },
  });
  expect(run.ok(), await run.text()).toBe(true);
}

/** The journal the page is given: a top-up, and a deduction made by the spec's real run (at its divide step). */
function journal(workspaceId: string) {
  return {
    wallet: {
      balance: 12.5,
      balanceMilli: 12_500,
      currencyOrUnit: "credits",
      updatedAt: "2026-12-09T10:05:00Z",
      netChange30d: 12.5,
      netChange30dMilli: 12_500,
      // Both entries are inside the last 30 days.
      netChangeLast30Days: 12.5,
      netChangeLast30DaysMilli: 12_500,
      entriesLast30Days: 2,
    },
    usageSummary: [{ metricKey: "workflow_executions", periodStart: "2026-12-01", periodEnd: "2026-12-31", totalQuantity: 1 }],
    journalEntries: [
      {
        entryId: "led_run",
        workspaceId,
        delta: -2.5,
        deltaMilli: -2_500,
        balanceAfter: 12.5,
        balanceAfterMilli: 12_500,
        reason: "Ledger E2E Flow run",
        idempotencyKey: `run:${RUN}`,
        runId: RUN,
        nodeId: "step_divide",
        createdAt: "2026-12-09T10:05:00Z",
      },
      {
        entryId: "led_topup",
        workspaceId,
        delta: 15,
        deltaMilli: 15_000,
        balanceAfter: 15,
        balanceAfterMilli: 15_000,
        reason: "Initial credit grant",
        idempotencyKey: "grant:1",
        runId: null,
        nodeId: null,
        createdAt: "2026-12-09T10:00:00Z",
      },
    ],
    totalCount: 2,
    nextCursor: null,
  };
}

test.describe("System ledgers (story 10.11)", () => {
  test("opens the wallet ledger under System ledgers, read-only with the reason in Preview and Production, follows a run link to its replay, and passes axe", async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    await seedProject(request);
    await signIn(page);
    await pickProject(page, PROJECT);
    // The ledger reads the project's preview sandbox D1: deploy one.
    expect((await page.request.post(`/api/projects/${PROJECT}/sandbox/deploy`, { data: {} })).status()).toBe(200);

    // Nothing on the local stack writes a credit_ledger row with a run (credit-wallet has no executor here and the seed
    // endpoint takes only blueprint tables), so the Preview ledger answer is the real one with the journal above in it.
    // The local stack gives Production no data store at all, so its workspaces and ledger answers are given in the shape
    // the data browser returns. Everything else, the run and its replay included, is real.
    // A real answer that isn't what the spec builds on is recorded and answered with a 502 (the page shows its error
    // state), never left hanging; the list is asserted empty after each step that loads the ledger.
    const routeProblems: string[] = [];
    await page.route(`**/api/projects/${PROJECT}/environments/*/ledger?*`, async (route: Route) => {
      const url = new URL(route.request().url());
      const workspaceId = url.searchParams.get("workspaceId") ?? "ws_default";
      if (url.pathname.includes("/environments/preview/")) {
        const real = await route.fetch();
        const text = await real.text();
        let body: Record<string, unknown> | null = null;
        try {
          body = JSON.parse(text) as Record<string, unknown>;
        } catch {
          body = null;
        }
        if (real.status() !== 200 || body?.readOnly !== true || typeof (body?.wallet as { netChangeLast30Days?: unknown })?.netChangeLast30Days !== "number") {
          routeProblems.push(`preview ledger answered ${real.status()}: ${text.slice(0, 300)}`);
          await route.fulfill({ status: 502, json: { error: { code: "E2E_UNEXPECTED_LEDGER", message: "unexpected ledger answer" } } });
          return;
        }
        await route.fulfill({ response: real, json: { ...body, ...journal(workspaceId) } });
        return;
      }
      await route.fulfill({ json: { ok: true, envName: "production", readOnly: true, immutable: true, workspaceId, ...journal(workspaceId) } });
    });
    await page.route(`**/api/projects/${PROJECT}/environments/production/data/workspaces*`, (route) =>
      route.fulfill({ json: { ok: true, envName: "production", workspaces: ["ws_ledger"] } }),
    );

    // Data -> System ledgers -> the wallet ledger.
    await page.goto(`/p/${PROJECT}/data`);
    const ledgers = page.getByTestId("data-table-list").getByRole("group", { name: "System ledgers" });
    await expect(ledgers.getByTestId("data-ledger-item-wallet-ledger")).toHaveAttribute("data-locked", "true", { timeout: 15_000 });
    await ledgers.getByTestId("data-ledger-item-wallet-ledger").click();
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/p/${PROJECT}/data/wallet-ledger`);

    const view = page.getByTestId("wallet-ledger-view");
    const journalTable = page.getByRole("table", { name: "Journal" });
    const runRow = journalTable.getByRole("row").filter({ hasText: "Ledger E2E Flow run" });
    const noEditActions = async () => {
      for (const name of [/^add\b/i, /^edit\b/i, /^delete\b/i, /^save\b/i, /^more actions\b/i]) await expect(view.getByRole("button", { name })).toHaveCount(0);
    };

    // Preview: the balance, the journal, the lock with its reason, no edit actions.
    await expect(view).toHaveAttribute("data-env", "preview");
    await expect(page.getByTestId("wallet-ledger-lock")).toContainText(LOCK);
    // The ledger has answered (summary or error), so a route problem shows here with its message.
    await expect(page.locator("[data-testid=wallet-ledger-summary], [data-testid=wallet-ledger-error]")).toBeVisible({ timeout: 15_000 });
    expect(routeProblems).toEqual([]);
    await expect(page.getByTestId("wallet-ledger-balance-value")).toHaveText("12.5");
    await expect(page.getByTestId("wallet-ledger-net-change-value")).toHaveText("+12.5");
    await expect(runRow).toContainText("-2.5");
    await expect(journalTable.getByRole("row").filter({ hasText: "Initial credit grant" })).toContainText("+15");
    await noEditActions();
    await axeClean(page, "[data-testid=wallet-ledger-view]");
    expect(await measureTells(page, "[data-testid=wallet-ledger-view]")).toEqual([]);

    // The data browser refuses a ledger write in both environments, whatever Studio shows.
    for (const envName of ["preview", "production"] as const) {
      const write = await page.request.post(`/api/projects/${PROJECT}/environments/${envName}/ledger?workspaceId=ws_ledger`, {
        data: { workspaceId: "ws_ledger", confirmWrite: true, balance: 999999 },
      });
      expect(write.status()).toBe(403);
      expect(((await write.json()) as { error: { code: string } }).error.code).toBe("LEDGER_IMMUTABLE_READ_ONLY");
    }

    // Production: the same read-only page, the same reason, still no edit actions.
    const envWell = page.getByTestId("wallet-ledger-env");
    await envWell.getByRole("combobox").click();
    await page.getByRole("option", { name: "Production", exact: true }).click();
    await expect(view).toHaveAttribute("data-env", "production");
    await expect.poll(() => new URL(page.url()).searchParams.get("env")).toBe("production");
    await expect(page.getByTestId("wallet-ledger-lock")).toContainText(LOCK);
    await expect(page.getByTestId("wallet-ledger-balance-value")).toHaveText("12.5");
    await expect(runRow).toBeVisible();
    await noEditActions();
    await axeClean(page, "[data-testid=wallet-ledger-view]");

    // A ledger table (the credit wallet's journal) opens read-only with the ledger's reason and no edit actions.
    await envWell.getByRole("combobox").click();
    await page.getByRole("option", { name: "Preview", exact: true }).click();
    await expect(view).toHaveAttribute("data-env", "preview");
    await ledgers.getByTestId("data-ledger-item-credit_ledger").click();
    const records = page.getByTestId("records-tab");
    await expect(records).toContainText("System ledgers are read-only in every environment.", { timeout: 15_000 });
    await expect(records.getByRole("button", { name: "Add record" })).toHaveCount(0);
    await expect(page.getByTestId("records-editing-on")).toHaveCount(0);

    // Back to the wallet ledger, then the deduction's run link: its href is the replay URL, and it opens the replay.
    await ledgers.getByTestId("data-ledger-item-wallet-ledger").click();
    const runLink = page.getByTestId("wallet-ledger-run-led_run");
    await expect(runLink).toHaveAttribute("href", new RegExp(`/p/${PROJECT}/workflows\\?run=${RUN}`));
    await runLink.click();
    await expect.poll(() => new URL(page.url()).searchParams.get("run")).toBe(RUN);
    await expect.poll(() => new URL(page.url()).pathname, { timeout: 15_000 }).toBe(`/p/${PROJECT}/workflows/${WORKFLOW}`);
    await expect(page.getByTestId("run-replay-banner")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("run-replay-banner")).toContainText(RUN);
    expect(routeProblems).toEqual([]);
  });
});
