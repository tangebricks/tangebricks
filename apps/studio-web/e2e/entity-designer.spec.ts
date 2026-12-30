import { expect, studioTest } from "./studio-test.ts";
import { addField, pickOption } from "./data-helpers.ts";
import { currentProject, newProject } from "./shell-helpers.ts";

const test = studioTest();

test.describe("Data tables: New table, the Fields tab, and the API tab's routes and SQL (Real Backend)", () => {
  test("creates invoices from New table (turning on dynamic-entities), rejects reserved route prefixes, adds 4 typed fields, shows its routes and generated SQL on the API tab, persists across F5 reload, and guards destructive field removal with a typed confirm", async ({
    page,
  }) => {
    await page.goto("/");

    // Sign in as owner against real Better Auth + STUDIO_DB
    await page.getByTestId("auth-email-input").fill("alice@example.com");
    await page.getByTestId("auth-password-input").fill("password12345");
    await page.getByTestId("auth-submit-button").click();

    await expect(page.getByTestId("studio-shell")).toBeVisible();

    // Create a dedicated empty project for this spec
    await newProject(page);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r0");
    const createdProjectSlug = await currentProject(page);
    expect(createdProjectSlug).toMatch(/^project-\d+$/);

    // Navigate to Data
    await page.getByTestId("sidebar-item-data").click();
    await expect(page.getByTestId("view-data")).toBeVisible();

    // 1. Story 10.9: New table is a sheet; with the Data tables brick off it says creating the table turns it on.
    await page.getByTestId("data-new-table").click();
    const sheet = page.locator("[data-slot=sheet]");
    await expect(sheet.getByTestId("new-table-brick-off")).toBeVisible();

    // 2. A reserved brick route prefix ("wallet") is refused, with the reason, and nothing is sent.
    await sheet.getByTestId("new-table-name").fill("wallet");
    await sheet.getByTestId("new-table-create").click();
    await expect(sheet).toContainText("A brick already serves routes at /api/wallet.");
    await expect(sheet.getByTestId("new-table-create")).toHaveAttribute("aria-disabled", "true");
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r0");

    // 3. invoices with its first field, amount (number, required): one revision, which also turns on dynamic-entities.
    await sheet.getByTestId("new-table-name").fill("invoices");
    await sheet.getByTestId("new-table-field-name").fill("amount");
    await pickOption(sheet, "Type", "number");
    await sheet.getByTestId("new-table-create").click();
    await expect(page.locator("[data-slot=sheet]")).toHaveCount(0);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r1");
    await expect(page.getByTestId("entity-list-item-invoices")).toBeVisible();
    // A saved new table opens on its Fields tab, saying it was created
    await expect(page.getByTestId("fields-created")).toBeVisible();

    // 4. The other fields, one revision each: status enum(draft|paid|void) required, customer_email string required
    //    unique indexed, paid_at datetime
    await addField(page, { name: "status", type: "enum", values: "draft, paid, void", required: true });
    await addField(page, { name: "customer_email", type: "string", required: true, unique: true, indexed: true });
    await addField(page, { name: "paid_at", type: "datetime" });
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r4");

    // 5. The field table renders as a table
    const tableStyles = await page.evaluate(() => {
      const table = document.querySelector('[data-testid="fields-tab"] table');
      const row = document.querySelector('[data-testid="field-row-amount"]')?.closest("tr");
      if (!table || !row) return null;
      return {
        tableDisplay: window.getComputedStyle(table).display,
        tableWidth: table.getBoundingClientRect().width,
        rowDisplay: window.getComputedStyle(row).display,
      };
    });
    expect(tableStyles).not.toBeNull();
    expect(tableStyles!.tableDisplay).toBe("table");
    expect(tableStyles!.tableWidth).toBeGreaterThan(400);
    expect(tableStyles!.rowDisplay).toBe("table-row");

    // 6. Story 10.10: the API tab shows the table's routes where the app serves them, and Show SQL the migration the
    //    deploy runs, in mono
    await page.getByRole("tab", { name: "API" }).click();
    await expect(page.getByTestId("api-route-create")).toContainText("POST /api/invoices");
    await page.getByRole("button", { name: "Show SQL" }).click();
    const ddlCode = page.getByRole("region", { name: "SQL of invoices" });
    await expect(ddlCode).toContainText('CREATE TABLE IF NOT EXISTS "ent_invoices"');
    await expect(ddlCode).toContainText('"workspace_id" TEXT NOT NULL');
    await expect(ddlCode).toContainText(`"status" TEXT NOT NULL CHECK ("status" IN ('draft', 'paid', 'void'))`);
    await expect(ddlCode).toContainText('"customer_email" TEXT NOT NULL CHECK (length("customer_email") <= 500)');
    await expect(ddlCode).toContainText('CREATE INDEX IF NOT EXISTS "ent_invoices_workspace_idx" ON "ent_invoices"("workspace_id", "created_at")');
    expect((await ddlCode.evaluate((el) => window.getComputedStyle(el.querySelector("pre")!).fontFamily)).toLowerCase()).toContain("mono");

    // 7. Reload page (F5) and verify invoices and its 4 fields, in order, persist from BlueprintDO
    await page.reload();
    await expect(page.getByTestId("studio-shell")).toBeVisible();
    await expect(page.getByTestId("project-switcher")).toHaveAttribute("data-project", createdProjectSlug);
    await page.getByTestId("sidebar-item-data").click();
    await expect(page.getByTestId("entity-list-item-invoices")).toBeVisible();
    await page.getByRole("tab", { name: /Fields/ }).click();
    await expect.poll(() => page.getByTestId(/^field-row-/).allTextContents()).toEqual(["amount", "status", "customer_email", "paid_at"]);
    // Each field kept its settings: required, unique and indexed survive the reload.
    const row = (field: string) => page.getByTestId(`field-row-${field}`).locator("xpath=ancestor::tr");
    await expect(row("amount")).toContainText("Required");
    await expect(row("status")).toContainText("Required");
    await expect(row("status")).toContainText("One of draft, paid, void");
    await expect(row("customer_email")).toContainText("Required");
    await expect(row("customer_email")).toContainText("Unique");
    await expect(row("customer_email")).toContainText("Indexed");
    await expect(row("paid_at")).toContainText("Optional");

    // 8. Removing paid_at names the data lost and waits for its name, then is one revision
    await page.getByRole("button", { name: "More actions for field paid_at of invoices" }).click();
    await page.getByRole("menuitem", { name: "Remove field" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("The paid_at value of every record in invoices, in every workspace, is deleted.");
    await expect(dialog.getByRole("button", { name: /^Remove field/ })).toHaveAttribute("aria-disabled", "true");
    await dialog.getByRole("textbox", { name: "Type paid_at to confirm" }).fill("paid_at");
    await dialog.getByRole("button", { name: /^Remove field/ }).click();
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r5");
    await expect(page.getByTestId("field-row-paid_at")).toHaveCount(0);
    await page.getByRole("tab", { name: "API" }).click();
    await page.getByRole("button", { name: "Show SQL" }).click();
    await expect(ddlCode).toContainText('CREATE TABLE IF NOT EXISTS "ent_invoices"');
    await expect(ddlCode).not.toContainText('"paid_at"');
  });
});
