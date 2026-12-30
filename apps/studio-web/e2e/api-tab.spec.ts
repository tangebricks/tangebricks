// Story 10.10: the API tab on the real backend. Open a table's API tab, copy a route's request (the clipboard holds the
// curl and a polite status says so), see the workflow that uses the table under Used by, expand Show SQL to the
// generated DDL, and pass axe and the tells check. Fields no longer shows the legacy designer's SQL, routes or Used by.
import AxeBuilder from "@axe-core/playwright";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { e2eAgentOpsWithReview } from "./project-token.ts";
import { pickProject } from "./shell-helpers.ts";
import { measureTells } from "./tells.ts";

const test = studioTest();

// A project of the spec's own: acme-saas is shared, and earlier specs change its tables.
const PROJECT = `api-${Date.now().toString(36)}`;

/** The project with the invoices table and a workflow whose trigger reads it. */
async function seedProject() {
  const res = await e2eAgentOpsWithReview(PROJECT, {
    summary: "Seed the API tab project",
    ops: [
      { opId: "api-1", type: "enable_brick", brickId: "multi-workspace", config: {} },
      { opId: "api-2", type: "enable_brick", brickId: "dynamic-entities", config: {} },
      {
        opId: "api-3",
        type: "add_entity",
        entity: {
          name: "invoices",
          workspaceScoped: true,
          fields: [
            { name: "title", type: "text", required: true, maxLength: 160 },
            { name: "amount", type: "integer", required: true, min: 0 },
            { name: "status", type: "enum", required: false, values: ["draft", "paid"] },
          ],
        },
      },
      {
        opId: "api-4",
        type: "add_workflow",
        workflow: {
          id: "wf-invoice-created",
          name: "Invoice created",
          trigger: { kind: "event", event: "dynamic-entities.record_created" },
          nodes: [
            { id: "trigger", type: "dynamic-entities.record_created", label: "Invoice created", data: { entity: "invoices" }, position: { x: 48, y: 48 } },
          ],
          edges: [],
        },
      },
    ],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByTestId("auth-email-input").fill("alice@example.com");
  await page.getByTestId("auth-password-input").fill("password12345");
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
}

async function axeClean(page: Page, scope: string) {
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).include(scope).analyze();
  const serious = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(
    serious.map((v) => v.id),
    JSON.stringify(serious.map((v) => v.nodes.map((n) => [n.target, n.failureSummary]))),
  ).toEqual([]);
}

test.describe("API tab (story 10.10)", () => {
  test("opens the API tab, copies a route's request, sees the workflow under Used by, expands Show SQL, and passes axe", async ({ page, context }) => {
    test.setTimeout(150_000);
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await seedProject();
    await signIn(page);
    await pickProject(page, PROJECT);
    await page.goto(`/p/${PROJECT}/data/invoices`);
    await expect(page.getByTestId("data-tab-panel")).toBeVisible({ timeout: 15_000 });
    await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });

    // The API tab is the URL's tab.
    await page.getByRole("tab", { name: "API" }).click();
    await expect.poll(() => new URL(page.url()).searchParams.get("tab")).toBe("api");
    const tab = page.getByTestId("data-api-tab");
    await expect(tab).toBeVisible();

    // The five routes where the app serves them.
    await expect(tab.getByTestId(/^api-route-/)).toHaveCount(5);
    const create = tab.getByTestId("api-route-create");
    await expect(create).toContainText("POST /api/invoices");

    // Copy request: the clipboard holds the curl, the status says so, and focus stays on the button.
    const copy = create.getByRole("button", { name: "Copy request for POST /api/invoices" });
    await copy.click();
    await expect(tab.getByRole("status")).toHaveText("Copied the POST /api/invoices request.");
    await expect(copy).toBeFocused();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toContain('curl -X POST "$APP_URL/api/invoices"');
    expect(copied).toContain('-H "X-Workspace-Id: $WORKSPACE_ID"');
    expect(copied).toContain('"amount": 1');

    // Used by: the brick that serves the table and the workflow whose trigger reads it.
    const usedBy = tab.getByTestId("api-used-by");
    await expect(usedBy.getByTestId("api-used-by-brick-dynamic-entities")).toBeVisible();
    await expect(usedBy.getByTestId("api-used-by-workflow-wf-invoice-created")).toContainText("Invoice created");

    // Show SQL: collapsed until asked for, then the generated DDL.
    await expect(tab.getByTestId("api-sql-code")).toHaveCount(0);
    const show = tab.getByRole("button", { name: "Show SQL" });
    await expect(show).toHaveAttribute("aria-expanded", "false");
    await show.click();
    await expect(tab.getByRole("button", { name: "Hide SQL" })).toHaveAttribute("aria-expanded", "true");
    const sql = tab.getByRole("region", { name: "SQL of invoices" });
    await expect(sql).toContainText('CREATE TABLE IF NOT EXISTS "ent_invoices"');
    await expect(sql).toContainText(`"status" TEXT CHECK ("status" IN ('draft', 'paid'))`);

    await axeClean(page, "[data-testid=data-api-tab]");
    expect(await measureTells(page, "[data-testid=data-api-tab]")).toEqual([]);

    // The legacy schema designer's panels are gone from Fields: no SQL, routes or Used by there.
    await page.getByRole("tab", { name: /Fields/ }).click();
    await expect(page.getByTestId("fields-tab")).toBeVisible();
    const panel = page.getByTestId("data-tab-panel");
    await expect(panel.getByRole("button", { name: "Show SQL" })).toHaveCount(0);
    await expect(panel.getByRole("region", { name: /^SQL of / })).toHaveCount(0);
    await expect(panel.getByText(/CREATE TABLE/)).toHaveCount(0);
    await expect(panel.getByText("Used by", { exact: true })).toHaveCount(0);
    await expect(panel.getByText("/api/invoices")).toHaveCount(0);

    // Opening the workflow from Used by goes to it.
    await page.getByRole("tab", { name: "API" }).click();
    await page.getByRole("button", { name: "Open the workflow Invoice created" }).click();
    await expect(page).toHaveURL(new RegExp(`/p/${PROJECT}/workflows/wf-invoice-created`));
  });
});
