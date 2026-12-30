import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, studioTest } from "./studio-test.ts";
import { pickProject } from "./shell-helpers.ts";

const test = studioTest();

// Story 0.11: brick tiers are derived honestly and recorded in evidence/brick-tiers.json. The badges must show exactly
// that tier, so the expected text is read from the evidence rather than hard-coded.
const brickTiers = (
  JSON.parse(readFileSync(resolve(import.meta.dirname, "../../../evidence/brick-tiers.json"), "utf8")) as {
    bricks: Array<{ id: string; tier: "production" | "beta" | "experimental" }>;
  }
).bricks;
// Story 10.1: a brick card shows a production brick's version (v1.2.3) and the tier's word for the others.
const TIER_BADGE = { production: /^v\d+\.\d+/, beta: "Beta", experimental: "Experimental" } as const;
function tierBadge(brickId: string): string | RegExp {
  const entry = brickTiers.find((b) => b.id === brickId);
  if (!entry) throw new Error(`${brickId} is not in evidence/brick-tiers.json`);
  return TIER_BADGE[entry.tier];
}

test.describe("CP2 Read-Only Studio Views End-to-End Verification", () => {
  test("verifies compiled Tailwind tokens, 2-panel horizontal layout, F5 session restoration, Overview Backend Map, Bricks with maturity badges, Entities DDL preview, Workflow Canvas, and History/Semantic Diff Drawer", async ({
    page,
  }) => {
    await page.goto("/");

    // Story 12.15: the page base is the black surface-0 token (#000000), not the old navy
    const bodyBg = await page.evaluate(() => window.getComputedStyle(document.body).backgroundColor);
    expect(bodyBg).toBe("rgb(0, 0, 0)");

    // Sign in as owner
    await page.getByTestId("auth-email-input").fill("alice@example.com");
    await page.getByTestId("auth-password-input").fill("password12345");
    await page.getByTestId("auth-submit-button").click();

    await expect(page.getByTestId("studio-shell")).toBeVisible();

    // Verify Top Bar computed height is 52px (story 7.7) and 3-panel shell lays out horizontally with non-zero bounding boxes (AC 1)
    const layoutMetrics = await page.evaluate(() => {
      const topbar = document.querySelector('[data-testid="studio-topbar"]');
      const leftNav = document.querySelector('[data-testid="studio-sidebar"]');
      const mainArea = document.querySelector('[data-testid="main-area"]');
      if (!topbar || !leftNav || !mainArea) return null;
      return {
        topbarHeight: window.getComputedStyle(topbar).height,
        leftBox: leftNav.getBoundingClientRect(),
        mainBox: mainArea.getBoundingClientRect(),
        viewportWidth: window.innerWidth,
        shellBg: window.getComputedStyle(document.querySelector('[data-testid="studio-shell"]')!).backgroundColor,
      };
    });
    expect(layoutMetrics).not.toBeNull();
    expect(layoutMetrics!.topbarHeight).toBe("52px");
    expect(layoutMetrics!.leftBox.width).toBeGreaterThan(200);
    expect(layoutMetrics!.mainBox.width).toBeGreaterThan(400);
    expect(layoutMetrics!.leftBox.x).toBeLessThan(layoutMetrics!.mainBox.x);
    // Story 13.1: no Inspector rail beside the page; the main area runs to the window's edge on the black ground.
    expect(Math.round(layoutMetrics!.mainBox.right)).toBe(layoutMetrics!.viewportWidth);
    expect(layoutMetrics!.shellBg).toBe("rgb(0, 0, 0)");
    await expect(page.getByTestId("right-dock")).toHaveCount(0);
    await expect(page.getByTestId("right-dock-collapsed")).toHaveCount(0);

    await pickProject(page, "acme-saas");

    // 1. Overview: What's in your app (story 8.8 replaced the backend map and its outline view)
    await expect(page.getByTestId("overview-contents")).toBeVisible();
    await expect(page.getByTestId("overview-bricks-credit-wallet")).toBeVisible();
    await expect(page.getByTestId("overview-tables-invoices")).toBeVisible();
    await expect(page.getByTestId("overview-workflows-wf-billing")).toBeVisible();

    // Verify F5 page reload keeps user signed in and restores the active project (AC 5)
    await page.reload();
    await expect(page.getByTestId("studio-shell")).toBeVisible();
    await expect(page.getByTestId("overview-contents")).toBeVisible();
    await expect(page.getByTestId("overview-bricks-credit-wallet")).toBeVisible();

    // 2. Bricks View & Maturity Badges (Production, Beta, Experimental)
    await page.getByTestId("sidebar-item-bricks").click();
    await expect(page.getByTestId("view-bricks")).toBeVisible();
    // One enabled brick of each honest tier present on acme-saas: dynamic-entities (Production), credit-wallet (Beta)
    expect(tierBadge("dynamic-entities")).toBe(TIER_BADGE.production);
    await expect(page.getByTestId("enabled-brick-maturity-dynamic-entities")).toHaveText(tierBadge("dynamic-entities"));
    await expect(page.getByTestId("enabled-brick-maturity-credit-wallet")).toHaveText(tierBadge("credit-wallet"));
    // Story 10.1: the catalog is its own tab.
    await page.getByRole("tab", { name: /^Catalog/ }).click();
    await expect(page.getByTestId("catalog-brick-maturity-document-parsing")).toHaveText(tierBadge("document-parsing"));

    // Experimental bricks hidden by default until toggled
    await expect(page.getByTestId("catalog-brick-card-scripting-sandbox")).toHaveCount(0);
    await page.getByTestId("bricks-experimental-toggle").click();
    expect(tierBadge("scripting-sandbox")).toBe("Experimental");
    await expect(page.getByTestId("catalog-brick-maturity-scripting-sandbox")).toHaveText(tierBadge("scripting-sandbox"));

    // Clicking a brick opens its read-only Inspector
    await page.getByTestId("catalog-brick-card-credit-wallet").click();
    await expect(page.getByTestId("inspector-brick-detail")).toBeVisible();

    // 3. Data (Entities) View
    await page.getByTestId("sidebar-item-data").click();
    await expect(page.getByTestId("view-data")).toBeVisible();
    await expect(page.getByTestId("entity-list-item-invoices")).toBeVisible();
    await page.getByTestId("entity-list-item-invoices").click();
    // Story 10.10: the generated SQL is on the API tab, behind Show SQL.
    await page.getByRole("tab", { name: "API" }).click();
    await page.getByRole("button", { name: "Show SQL" }).click();
    await expect(page.getByRole("region", { name: "SQL of invoices" })).toContainText('CREATE TABLE IF NOT EXISTS "ent_invoices"');

    // 4. Workflows Canvas View
    await page.getByTestId("sidebar-item-workflows").click();
    await expect(page.getByTestId("view-workflows")).toBeVisible();
    await expect(page.getByTestId("workflow-reactflow-canvas")).toBeVisible();
    await page.getByTestId("canvas-node-node-pick").dispatchEvent("click");
    await expect(page.getByTestId("inspector-node-id")).toHaveText("node-pick");

    // 5. History: one timeline (story 8.7); a revision's row shows what it changed in plain words
    await page.getByTestId("sidebar-item-history").click();
    await expect(page.getByTestId("view-history")).toBeVisible();
    const revisionTwo = page
      .getByTestId("view-history")
      .getByRole("option")
      .filter({ has: page.getByText(/· revision 2$/) });
    await revisionTwo.click();
    await expect(page.getByTestId("history-detail")).toHaveAttribute("data-revision", "2");
    await expect(page.getByTestId("history-detail-diff")).toBeVisible({ timeout: 15_000 });
  });
});
