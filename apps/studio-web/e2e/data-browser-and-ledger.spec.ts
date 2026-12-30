import { expect, studioTest } from "./studio-test.ts";

const test = studioTest();

test.describe("Workspace-Scoped Data Browser & Read-Only Production Guardrails (Real Backend)", () => {
  test("enforces workspace_A vs workspace_B row isolation across 20 seeded rows, hides system tables, blocks ledger/production writes, shows the no-data-store state in production, and persists confirmed preview entity edits + audit log across F5 reload", async ({
    page,
  }) => {
    await page.goto("/");

    // 1. Sign in as Alice (Owner) against real Better Auth + STUDIO_DB
    await page.getByTestId("auth-email-input").fill("alice@example.com");
    await page.getByTestId("auth-password-input").fill("password12345");
    await page.getByTestId("auth-submit-button").click();

    await expect(page.getByTestId("studio-shell")).toBeVisible();
    await expect(page.getByTestId("project-switcher")).toHaveAttribute("data-project", "acme-saas");

    // 2. Story 17: the project's data lives in its own data store, the active preview sandbox D1 (never STUDIO_DB).
    // Deploy a preview sandbox, then seed 10 rows in workspace_A and 10 in workspace_B into the blueprint's invoices
    // entity table (real columns only; the seed refuses raw DDL and non-entity tables).
    const sandboxDeployRes = await page.request.post("/api/projects/acme-saas/sandbox/deploy", { data: {} });
    expect(sandboxDeployRes.status()).toBe(200);

    const workspaceAInvoices = Array.from({ length: 10 }, (_, idx) => {
      const n = idx + 1;
      return {
        id: `inv_a_${n}`,
        workspace_id: "workspace_A",
        title: `INV-A-${n}`,
        amount_cents: n * 100,
        created_at: `2026-04-19T10:${String(n).padStart(2, "0")}:00Z`,
      };
    });
    const workspaceBInvoices = Array.from({ length: 10 }, (_, idx) => {
      const n = idx + 1;
      return {
        id: `inv_b_${n}`,
        workspace_id: "workspace_B",
        title: `INV-B-${n}`,
        amount_cents: n * 1000,
        created_at: `2026-04-19T11:${String(n).padStart(2, "0")}:00Z`,
      };
    });

    const seedRes = await page.request.post("/api/projects/acme-saas/environments/preview/data/seed", {
      data: {
        tables: {
          ent_invoices: [...workspaceAInvoices, ...workspaceBInvoices],
        },
      },
    });
    expect(seedRes.status()).toBe(200);

    // 3. Data -> invoices: Records (story 10.8) is the table's default tab
    await page.getByTestId("sidebar-item-data").click();
    await expect(page.getByTestId("view-data")).toBeVisible();
    await page.getByTestId("entity-list-item-invoices").click();
    const records = page.getByTestId("records-tab");
    await expect(records).toBeVisible();
    const grid = page.getByRole("table", { name: "Records in invoices" });
    const cell = (id: string) => grid.getByRole("cell", { name: id, exact: true });

    // 4. The grid sits beside the Data page's table list, a real table with typed headers
    await expect(grid).toBeVisible();
    const box = await records.boundingBox();
    expect(box!.width).toBeGreaterThan(500);
    expect(await grid.evaluate((el) => window.getComputedStyle(el).display)).toBe("table");
    await expect(grid.getByRole("columnheader", { name: /amount_cents/ })).toContainText("number");

    // 5. workspace_A is selected and strictly isolates workspace_A's 10 invoices; system tables are not listed
    const wsWell = page.getByTestId("records-workspace");
    await expect(wsWell).toHaveAttribute("data-workspace", "workspace_A");
    await expect(page.getByTestId("entity-list-item-px_connections")).toHaveCount(0);
    await expect(cell("inv_a_1")).toBeVisible();
    await expect(cell("inv_a_10")).toBeVisible();
    await expect(cell("inv_b_1")).toHaveCount(0);

    // The workspace well and the "Editing on" badge are styled, not bare browser controls.
    await expect(page.getByTestId("records-editing-on")).toBeVisible();
    const styles = await page.evaluate(() => {
      const trigger = document.querySelector('[data-testid="records-workspace"] [role="combobox"]');
      const badge = document.querySelector('[data-testid="records-editing-on"]');
      if (!trigger || !badge) return null;
      const badgeStyle = window.getComputedStyle(badge);
      return {
        wsBg: window.getComputedStyle(trigger).backgroundColor,
        badgeColor: badgeStyle.color,
        badgeFontSize: parseFloat(badgeStyle.fontSize),
      };
    });
    expect(styles).not.toBeNull();
    expect(styles!.wsBg).not.toBe("rgba(0, 0, 0, 0)");
    expect(styles!.badgeColor).not.toBe("rgba(0, 0, 0, 0)");
    expect(styles!.badgeFontSize).toBeGreaterThanOrEqual(12);

    // 6. The workspace well to workspace_B -> only workspace_B's 10 invoices
    const pickWorkspace = async (ws: string) => {
      await wsWell.getByRole("combobox").click();
      await page.getByRole("option", { name: ws, exact: true }).click();
      await expect(wsWell).toHaveAttribute("data-workspace", ws);
    };
    await pickWorkspace("workspace_B");
    await expect(cell("inv_b_1")).toBeVisible();
    await expect(cell("inv_b_10")).toBeVisible();
    await expect(cell("inv_a_1")).toHaveCount(0);

    // Back to workspace_A and the filter well (amount_cents is more than 800 -> only inv_a_9 and inv_a_10)
    await pickWorkspace("workspace_A");
    await expect(cell("inv_a_1")).toBeVisible();
    const filter = page.getByTestId("records-filter");
    await filter.getByRole("combobox", { name: "Filter field" }).click();
    await page.getByRole("option", { name: "amount_cents", exact: true }).click();
    await filter.getByRole("combobox", { name: "Filter condition" }).click();
    await page.getByRole("option", { name: "is more than", exact: true }).click();
    await filter.getByRole("textbox", { name: "Filter value" }).fill("800");
    await filter.getByRole("button", { name: "Apply" }).click();
    await expect(cell("inv_a_9")).toBeVisible();
    await expect(cell("inv_a_10")).toBeVisible();
    await expect(cell("inv_a_1")).toHaveCount(0);
    await filter.getByRole("button", { name: "Clear" }).click();
    await expect(cell("inv_a_1")).toBeVisible();

    // 7. Ledger tables are immutable in the API whatever the data store holds
    const ledgerWriteRes = await page.request.post("/api/projects/acme-saas/environments/preview/data/tables/wallet_ledger/rows?workspaceId=workspace_A", {
      data: {
        workspaceId: "workspace_A",
        confirmWrite: true,
        row: {
          id: "led_illegal",
          entry_type: "grant",
          delta_credits: 999999,
          balance_after: 999999,
          reason: "Tamper",
        },
      },
    });
    expect(ledgerWriteRes.status()).toBe(403);
    const ledgerWriteJson = (await ledgerWriteRes.json()) as { error: { code: string } };
    expect(ledgerWriteJson.error.code).toBe("LEDGER_IMMUTABLE_READ_ONLY");

    // 8. Production -> the lock and its reason; Studio cannot reach production data (story 17), so the tab shows the
    // no-data-store state instead of records; Add record is gone with the grid, and writes are still refused with 403
    const envWell = page.getByTestId("records-env");
    await envWell.getByRole("combobox").click();
    await page.getByRole("option", { name: "Production", exact: true }).click();
    await expect(envWell).toHaveAttribute("data-env", "production");
    await expect(page.getByTestId("records-lock")).toContainText("Production is read-only");
    await expect(page.getByTestId("records-no-data-store")).toBeVisible();
    await expect(records.getByRole("alert")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Add record" })).toHaveCount(0);
    await expect(cell("inv_a_1")).toHaveCount(0);

    const prodWriteRes = await page.request.post("/api/projects/acme-saas/environments/production/data/tables/ent_invoices/rows?workspaceId=workspace_A", {
      data: {
        workspaceId: "workspace_A",
        confirmWrite: true,
        row: {
          id: "inv_prod_blocked",
          title: "Blocked Prod Write",
          amount_cents: 500,
          created_at: "2026-04-19T12:00:00Z",
        },
      },
    });
    expect(prodWriteRes.status()).toBe(403);
    const prodWriteJson = (await prodWriteRes.json()) as { error: { code: string } };
    expect(prodWriteJson.error.code).toBe("PRODUCTION_DATA_WRITE_FORBIDDEN");

    // 9. Back to Preview -> edit inv_a_1 in its sheet with a confirm -> the grid, the audit trail and an F5 reload agree
    await envWell.getByRole("combobox").click();
    await page.getByRole("option", { name: "Preview", exact: true }).click();
    await expect(page.getByTestId("records-editing-on")).toBeVisible();
    await expect(page.getByTestId("records-no-data-store")).toHaveCount(0);
    await expect(cell("inv_a_1")).toBeVisible();

    await cell("inv_a_1").click();
    await page.getByTestId("record-field-title").fill("Invoice A-1 Updated E2E");
    await page.getByTestId("record-field-amount_cents").fill("2500");
    await page.getByTestId("record-sheet-save").click();
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByTestId("record-sheet-save")).toHaveCount(0);

    const row = grid.getByRole("row").filter({ has: page.getByRole("cell", { name: "inv_a_1", exact: true }) });
    await expect(row).toContainText("Invoice A-1 Updated E2E");
    await expect(row).toContainText("2500");
    await expect(page.getByTestId("records-audit-latest")).toContainText("changed inv_a_1");

    // 10. Reload (F5): the updated record and its audit entry persist in real D1
    await page.reload();
    await expect(page.getByTestId("studio-shell")).toBeVisible();
    await page.getByTestId("sidebar-item-data").click();
    await page.getByTestId("entity-list-item-invoices").click();
    await expect(page.getByTestId("records-tab")).toBeVisible();
    await expect(grid.getByRole("row").filter({ has: page.getByRole("cell", { name: "inv_a_1", exact: true }) })).toContainText("Invoice A-1 Updated E2E");
    await expect(page.getByTestId("records-audit-latest")).toContainText("changed inv_a_1");
  });

  test("Story 6.2: renders Read-Only Credit Wallet & Usage Ledger viewer from the preview sandbox, shows the no-data-store state in production, enforces LEDGER_IMMUTABLE_READ_ONLY in preview & production, and persists across F5 reload", async ({
    page,
  }) => {
    await page.goto("/");

    await page.getByTestId("auth-email-input").fill("alice@example.com");
    await page.getByTestId("auth-password-input").fill("password12345");
    await page.getByTestId("auth-submit-button").click();

    await expect(page.getByTestId("studio-shell")).toBeVisible();

    // 1. Story 17: the ledger reads the project's own data store, the active preview sandbox D1 (never STUDIO_DB)
    const sandboxDeployRes = await page.request.post("/api/projects/acme-saas/sandbox/deploy", { data: {} });
    expect(sandboxDeployRes.status()).toBe(200);

    // 2. Navigate to Data -> Wallet & Usage Ledger tab
    await page.getByTestId("sidebar-item-data").click();
    await expect(page.getByTestId("view-data")).toBeVisible();
    // Story 10.7: the wallet ledger sits under System ledgers
    await page.getByTestId("data-ledger-item-wallet-ledger").click();
    await expect(page.getByTestId("wallet-ledger-view")).toBeVisible();

    // 3. The preview sandbox's credit-wallet tables are empty: the read-only ledger (story 10.11's page) renders with a
    // zero balance, the lock and its reason, and the journal's teaching empty state
    await expect(page.getByTestId("wallet-ledger-lock")).toContainText("Read-only in every environment.");
    await expect(page.getByTestId("wallet-ledger-balance-value")).toHaveText("0");
    await expect(page.getByTestId("wallet-ledger-no-data-store")).toHaveCount(0);
    await expect(page.getByTestId("wallet-ledger-error")).toHaveCount(0);
    await expect(page.getByRole("table", { name: "Journal" })).toBeVisible();
    const ledgerStyles = await page.evaluate(() => {
      const view = document.querySelector('[data-testid="wallet-ledger-view"]');
      const balanceTile = document.querySelector('[data-testid="wallet-ledger-balance"]');
      if (!view || !balanceTile) return null;
      return {
        viewDisplay: window.getComputedStyle(view).display,
        viewWidth: view.getBoundingClientRect().width,
        balanceElevated: balanceTile.classList.contains("elev-1"),
      };
    });
    expect(ledgerStyles).not.toBeNull();
    expect(ledgerStyles!.viewDisplay).toBe("flex");
    expect(ledgerStyles!.viewWidth).toBeGreaterThan(500);
    expect(ledgerStyles!.balanceElevated).toBe(true);

    // 4. Production has no data store Studio can reach: the API answers 503 NOT_CONFIGURED
    const prodLedgerRes = await page.request.get("/api/projects/acme-saas/environments/production/ledger?workspaceId=workspace_A");
    expect(prodLedgerRes.status()).toBe(503);
    const prodLedgerBody = (await prodLedgerRes.json()) as { error: { code: string } };
    expect(prodLedgerBody.error.code).toBe("NOT_CONFIGURED");

    // 5. Verify LEDGER_IMMUTABLE_READ_ONLY on direct write attempts in both preview and production
    for (const envName of ["preview", "production"] as const) {
      const ledgerWrite = await page.request.post(`/api/projects/acme-saas/environments/${envName}/ledger?workspaceId=workspace_A`, {
        data: { workspaceId: "workspace_A", confirmWrite: true, balance: 999999 },
      });
      expect(ledgerWrite.status()).toBe(403);
      const ledgerWriteBody = (await ledgerWrite.json()) as { error: { code: string } };
      expect(ledgerWriteBody.error.code).toBe("LEDGER_IMMUTABLE_READ_ONLY");
    }

    // 6. Reload page (F5) and verify the Wallet & Usage Ledger tab persists
    await page.reload();
    // (the wallet ledger is in the path, /data/wallet-ledger; the sidebar's Data link opens the page fresh, on its first table)
    await expect(page.getByTestId("studio-shell")).toBeVisible();
    await expect(page.getByTestId("wallet-ledger-view")).toBeVisible();
    await expect(page.getByTestId("wallet-ledger-lock")).toBeVisible();
  });
});
