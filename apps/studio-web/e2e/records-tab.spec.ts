// Story 10.8: the Records tab on the real backend. Filter the records, add one and edit one in Preview (each with a
// confirm), see both in the audit trail; switch to Production and see the lock with its reason and no edit actions; a
// viewer sees the read-only reason; axe passes on the grid and the tells check on the tab.
import AxeBuilder from "@axe-core/playwright";
import { WEB } from "./addresses.ts";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { e2eAgentOpsWithReview } from "./project-token.ts";
import { pickProject } from "./shell-helpers.ts";
import { measureTells } from "./tells.ts";

const test = studioTest();

// A project of the spec's own, in Acme (so the seeded viewer sees it too). acme-saas is shared: earlier specs change
// its bricks and deploy its sandbox, so a deploy here would land on whatever they left behind.
const PROJECT = `records-${Date.now().toString(36)}`;
const WS = "ws_records";

/** The project with the bricks and the invoices table this spec reads and writes. */
async function seedProject() {
  const res = await e2eAgentOpsWithReview(PROJECT, {
    summary: "Seed the records project",
    ops: [
      { opId: "rec-1", type: "enable_brick", brickId: "multi-workspace", config: {} },
      { opId: "rec-2", type: "enable_brick", brickId: "dynamic-entities", config: {} },
      {
        opId: "rec-3",
        type: "add_entity",
        entity: {
          name: "invoices",
          workspaceScoped: true,
          fields: [
            { name: "title", type: "text", required: true, maxLength: 160 },
            { name: "amount_cents", type: "number", required: true, min: 0 },
          ],
        },
      },
    ],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

async function signIn(page: Page, email: string, password: string) {
  await page.goto("/");
  await page.getByTestId("auth-email-input").fill(email);
  await page.getByTestId("auth-password-input").fill(password);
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

test.describe("Records tab (story 10.8)", () => {
  test("filters records, adds and edits one in Preview with a confirm, shows them in the audit trail, locks Production and the viewer with the reason", async ({
    page,
    browser,
  }) => {
    test.setTimeout(180_000);
    await seedProject();
    await signIn(page, "alice@example.com", "password12345");
    await pickProject(page, PROJECT);

    // The project's records live in its preview sandbox's D1: deploy one and seed a workspace of its own.
    expect((await page.request.post(`/api/projects/${PROJECT}/sandbox/deploy`, { data: {} })).status()).toBe(200);
    const seeded = Array.from({ length: 6 }, (_, i) => ({
      id: `rec_${i + 1}`,
      workspace_id: WS,
      title: `Record ${i + 1}`,
      amount_cents: (i + 1) * 100,
      created_at: `2026-12-08T10:0${i}:00Z`,
    }));
    expect((await page.request.post(`/api/projects/${PROJECT}/environments/preview/data/seed`, { data: { tables: { ent_invoices: seeded } } })).status()).toBe(
      200,
    );

    await page.goto(`/p/${PROJECT}/data/invoices?ws=${WS}`);
    const records = page.getByTestId("records-tab");
    await expect(records).toBeVisible({ timeout: 15_000 });
    const grid = page.getByRole("table", { name: "Records in invoices" });
    const cell = (text: string) => grid.getByRole("cell", { name: text, exact: true });
    await expect(page.getByTestId("records-workspace")).toHaveAttribute("data-workspace", WS);
    await expect(cell("rec_1")).toBeVisible();
    await expect(page.getByTestId("records-editing-on")).toHaveText("Editing is on in Preview");
    // The sticky header shows each column's type.
    await expect(grid.getByRole("columnheader", { name: /title/ })).toContainText("text");

    // Filter: amount_cents is more than 400 -> rec_5 and rec_6 only.
    const filter = page.getByTestId("records-filter");
    await filter.getByRole("combobox", { name: "Filter field" }).click();
    await page.getByRole("option", { name: "amount_cents", exact: true }).click();
    await filter.getByRole("combobox", { name: "Filter condition" }).click();
    await page.getByRole("option", { name: "is more than", exact: true }).click();
    await filter.getByRole("textbox", { name: "Filter value" }).fill("400");
    await filter.getByRole("button", { name: "Apply" }).click();
    await expect(cell("rec_5")).toBeVisible();
    await expect(cell("rec_6")).toBeVisible();
    await expect(cell("rec_1")).toHaveCount(0);
    await filter.getByRole("button", { name: "Clear" }).click();
    await expect(cell("rec_1")).toBeVisible();

    // Axe on the grid and the wells, and the tells check on the tab.
    await axeClean(page, "[data-testid=records-tab]");
    expect(await measureTells(page, "[data-testid=records-tab]")).toEqual([]);

    // Add a record: the sheet's Save asks a confirm, and focus comes back to Add record when it closes.
    const add = records.getByRole("button", { name: "Add record" });
    await add.click();
    await page.getByTestId("record-field-title").fill("Added from Records");
    await page.getByTestId("record-field-amount_cents").fill("777");
    await page.getByTestId("record-sheet-save").click();
    await expect(page.getByText("Add this record to invoices?")).toBeVisible();
    await page.getByRole("button", { name: "Add record" }).last().click();
    await expect(page.getByTestId("record-sheet-save")).toHaveCount(0);
    await expect(add).toBeFocused();
    await expect(grid.getByRole("row").filter({ hasText: "Added from Records" })).toBeVisible();

    // Edit rec_2 from its row.
    await cell("rec_2").click();
    await page.getByTestId("record-field-title").fill("Record 2 edited");
    await page.getByTestId("record-sheet-save").click();
    await expect(page.getByText("Save the changes to rec_2?")).toBeVisible();
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByTestId("record-sheet-save")).toHaveCount(0);
    await expect(grid.getByRole("row").filter({ has: page.getByRole("cell", { name: "rec_2", exact: true }) })).toContainText("Record 2 edited");

    // The latest audit entry, then the audit trail with both writes.
    await expect(page.getByTestId("records-audit-latest")).toContainText("changed rec_2 (title)");
    await page.getByTestId("records-audit-open").click();
    const trail = page.getByTestId("records-audit-trail");
    await expect(trail.getByRole("row").filter({ hasText: "rec_2" })).toContainText("Changed");
    await expect(trail.getByRole("row").filter({ hasText: "Added" })).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(trail).toHaveCount(0);

    // Production: the lock with its reason, and no edit actions. The local stack gives Production no data store (story 17
    // deploys only the preview sandbox), so this checks the lock over the empty state; the lock over real Production
    // records is covered by the unit test "shows the lock and the reason in Production, with Add record and the row actions disabled" in records-tab.test.tsx.
    const envWell = page.getByTestId("records-env");
    await envWell.getByRole("combobox").click();
    await page.getByRole("option", { name: "Production", exact: true }).click();
    await expect(envWell).toHaveAttribute("data-env", "production");
    await expect(records).toContainText("Production is read-only. Switch to Preview to add or edit records.");
    await expect(page.getByTestId("records-editing-on")).toHaveCount(0);
    await expect(records.getByRole("button", { name: "Add record" })).toHaveCount(0);
    await expect(page.getByTestId("records-audit")).toHaveCount(0);

    // A viewer sees the read-only reason and no way to write.
    const viewerContext = await browser.newContext({ baseURL: WEB, viewport: { width: 1440, height: 900 } });
    const viewer = await viewerContext.newPage();
    await signIn(viewer, "viewer@example.com", "viewerpass123");
    await pickProject(viewer, PROJECT);
    await viewer.goto(`/p/${PROJECT}/data/invoices?ws=${WS}`);
    const viewerRecords = viewer.getByTestId("records-tab");
    await expect(viewerRecords).toContainText("Viewers can't edit records.", { timeout: 15_000 });
    await expect(viewer.getByTestId("records-editing-on")).toHaveCount(0);
    // The grid shows the records; Add record stays visible, disabled with the reason.
    await expect(viewerRecords.getByRole("cell", { name: "rec_1", exact: true })).toBeVisible();
    await expect(viewerRecords.getByRole("button", { name: "Add record" })).toHaveAttribute("aria-disabled", "true");
    await viewerContext.close();
  });
});
