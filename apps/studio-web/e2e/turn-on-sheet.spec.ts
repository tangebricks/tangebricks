// Story 10.2: the turn-on sheet on the Bricks page. Turning on a brick that needs another shows "This will also turn
// on" and what it adds; confirming turns both on in one revision and one Ctrl+Z turns both off; a conflicting brick's
// confirm is disabled with the reason; axe and the tells check pass with the sheet open.
import AxeBuilder from "@axe-core/playwright";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { currentProject, newProject } from "./shell-helpers.ts";
import { measureTells } from "./tells.ts";

const test = studioTest();

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByTestId("auth-email-input").fill("alice@example.com");
  await page.getByTestId("auth-password-input").fill("password12345");
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
}

async function revision(page: Page): Promise<number> {
  const value = (await page.getByTestId("env-chip").getAttribute("data-current-revision")) ?? "r0";
  return Number(value.slice(1));
}

async function checkSheet(page: Page) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).include("[data-slot=sheet]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const serious = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(
    serious.map((v) => v.id),
    JSON.stringify(serious.map((v) => v.nodes.map((n) => [n.target, n.failureSummary]))),
  ).toEqual([]);
  expect(await measureTells(page, "[data-slot=sheet]")).toEqual([]);
}

test.describe("Turn-on sheet (story 10.2)", () => {
  test("turns on a brick and the brick it needs in one revision, undone with one Ctrl+Z; a conflict blocks confirm", async ({ page }) => {
    await signIn(page);
    await newProject(page);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r0");
    const project = await currentProject(page);
    await page.goto(`/p/${project}/bricks?tab=catalog`);
    await expect(page.getByTestId("view-bricks")).toHaveAttribute("data-tab", "catalog", { timeout: 15_000 });

    // The sheet names what else turns on and what the brick adds.
    await page.getByTestId("catalog-brick-enable-credit-wallet").click();
    const sheet = page.getByRole("dialog", { name: "Turn on Ledger & Credit Wallet" });
    await expect(sheet).toBeVisible();
    await expect(page.getByTestId("brick-enable-requires")).toContainText("This will also turn on: Multi-Tenant Hierarchy.");
    await expect(sheet.getByRole("list", { name: "Routes" })).toContainText("/api/wallet");
    await expect(sheet.getByRole("list", { name: "Workflow steps" })).toContainText("Debit Credits");
    await expect(sheet.getByRole("list", { name: "Tables" })).toContainText("credit_wallets");
    await expect(page.getByTestId("brick-enable-money")).toContainText("moves money");
    await checkSheet(page);

    // Confirm: one revision, both on.
    const before = await revision(page);
    await page.getByTestId("brick-enable-confirm").click();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${before + 1}`);
    await expect(page.getByTestId("catalog-brick-card-credit-wallet")).not.toHaveAttribute("data-state", "off");
    await expect(page.getByTestId("catalog-brick-card-multi-workspace")).not.toHaveAttribute("data-state", "off");
    // Focus goes back to the card's control, which now turns the brick off.
    await expect(page.getByTestId("catalog-brick-disable-credit-wallet")).toBeFocused();

    // One Ctrl+Z turns both off again.
    await page.keyboard.press("Control+z");
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${before + 2}`);
    await expect(page.getByTestId("catalog-brick-card-credit-wallet")).toHaveAttribute("data-state", "off");
    await expect(page.getByTestId("catalog-brick-card-multi-workspace")).toHaveAttribute("data-state", "off");

    // A conflicting brick: confirm is disabled, with the reason beside it.
    await page.getByTestId("catalog-brick-enable-subscription-plans").click();
    await page.getByTestId("brick-enable-confirm").click();
    await expect(page.getByTestId("catalog-brick-card-subscription-plans")).not.toHaveAttribute("data-state", "off");
    await page.getByTestId("catalog-brick-enable-outbound-webhooks").click();
    await expect(page.getByTestId("brick-enable-conflicts")).toContainText("It can't run beside Subscription & Plan Entitlements.");
    await expect(page.getByTestId("brick-enable-confirm")).toBeDisabled();
    await expect(page.locator("[data-slot=sheet]")).toContainText("Turn off Subscription & Plan Entitlements first");
    await checkSheet(page);
    // Enter on the focused, disabled confirm sends nothing.
    let opsRequests = 0;
    page.on("request", (request) => {
      if (request.method() === "POST" && new URL(request.url()).pathname.endsWith("/ops")) opsRequests += 1;
    });
    await page.getByTestId("brick-enable-confirm").focus();
    await page.keyboard.press("Enter");
    await page.waitForTimeout(500);
    expect(opsRequests).toBe(0);
    await expect(page.locator("[data-slot=sheet]")).toBeVisible();
    // Escape closes it and focus goes back to the Turn on that opened it.
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-slot=sheet]")).toHaveCount(0);
    await expect(page.getByTestId("catalog-brick-enable-outbound-webhooks")).toBeFocused();
  });
});
