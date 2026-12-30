// Story 11.20 (R16): no simulated success left in Studio. Deploys (its page and its deploy plan sheet, where the token
// line lives) and Connections show neither the old '4/4 Verified' token line nor the Case B preview card; the token
// line there is the token's last real check. The source and the production bundle are checked by
// scripts/check-no-simulated-success.ts (`pnpm lint:simulated`).
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { pickProject } from "./shell-helpers.ts";
import { stubMajorUpgradeStudio } from "./upgrade-ack-stubs.ts";

const test = studioTest();

// the rendered text of the whole region, across lines and elements; any "N/N Verified" or "N of N verified"
const TOKEN_LINE = /\d+\s*\/\s*\d+\s*Verified|\bof\s+\d+\s+(?:permissions?\s+)?verified|Token permissions\s*4\s*\/\s*4/i;

async function expectNoFakes(page: Page, scope: string) {
  const root = page.getByTestId(scope);
  await expect(root).toBeVisible({ timeout: 15_000 });
  await expect(root).not.toContainText(TOKEN_LINE);
  await expect(page.locator('[data-testid="case-b-widget-preview"], [data-testid^="case-b-"]')).toHaveCount(0);
  await expect(page.getByText(/Case B/i)).toHaveCount(0);
}

test.describe("No simulated success (story 11.20)", () => {
  test("Deploys, its deploy plan sheet and Connections show no '4/4 Verified' token line and no Case B card", async ({ page }) => {
    // acme-saas with a connected account (the environments answered as in the 6.2 stubs), so the sheet opens on a plan.
    await stubMajorUpgradeStudio(page, { planAccepts: true });
    await page.goto("/");
    await page.getByTestId("auth-email-input").fill("alice@example.com");
    await page.getByTestId("auth-password-input").fill("password12345");
    await page.getByTestId("auth-submit-button").click();
    await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
    await pickProject(page, "acme-saas");

    await page.goto("/p/acme-saas/deploys");
    await expect(page.getByTestId("view-deploys")).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
    await expectNoFakes(page, "view-deploys");

    // The deploy plan sheet: its token line is a real check's (or the reason there is none), never '4/4 Verified'.
    await page.getByTestId("deploys-env-deploy-preview").click();
    const sheet = page.getByTestId("deploy-plan-sheet");
    await expect(sheet).toBeVisible({ timeout: 15_000 });
    await expect(sheet.getByTestId("deploy-plan-token-line").first()).toBeVisible({ timeout: 15_000 });
    await expectNoFakes(page, "deploy-plan-sheet");
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);

    await page.goto("/p/acme-saas/connections");
    await expectNoFakes(page, "view-connections");
  });
});
