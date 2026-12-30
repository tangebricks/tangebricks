// Story 10.1's tracer: the Bricks page on the new shell. /p/$project/bricks?tab=catalog&category=<one> opens Catalog
// on that category's cards with their state words; turning a brick on from its card goes through the turn-on
// sheet (story 10.2) and makes one revision; selecting a card puts the brick in the path (keeping the view) and a reload keeps both;
// a viewer sees the lock and the reason with no turn-on action. Axe and the tells check run on the page.
import AxeBuilder from "@axe-core/playwright";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { currentProject, newProject } from "./shell-helpers.ts";
import { measureTells } from "./tells.ts";

const test = studioTest();

async function signIn(page: Page, email: string, password: string) {
  await page.goto("/");
  await page.getByTestId("auth-email-input").fill(email);
  await page.getByTestId("auth-password-input").fill(password);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
}

async function revision(page: Page): Promise<number> {
  const value = (await page.getByTestId("env-chip").getAttribute("data-current-revision")) ?? "r0";
  return Number(value.slice(1));
}

async function checkPage(page: Page) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).include("[data-testid=view-bricks]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const serious = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(
    serious.map((v) => v.id),
    JSON.stringify(serious.map((v) => v.nodes.map((n) => [n.target, n.failureSummary]))),
  ).toEqual([]);
  expect(await measureTells(page, "[data-testid=view-bricks]")).toEqual([]);
}

test.describe("Bricks page (story 10.1)", () => {
  test("opens Catalog on a category by URL, turns a brick on through the turn-on sheet, keeps the selection on reload", async ({ page }) => {
    await signIn(page, "alice@example.com", "password12345");
    await newProject(page);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r0");
    const project = await currentProject(page);

    // A new project has no bricks: In your app teaches and points at the catalog.
    await page.getByTestId("sidebar-item-bricks").click();
    await expect(page.getByTestId("bricks-app-empty")).toBeVisible();
    await page.getByRole("button", { name: "Browse the catalog" }).click();
    await expect.poll(() => new URL(page.url()).searchParams.get("tab")).toBe("catalog");
    // A tab switch is a history entry: Back returns to In your app.
    await page.goBack();
    await expect(page.getByTestId("view-bricks")).toHaveAttribute("data-tab", "app");
    await expect.poll(() => new URL(page.url()).searchParams.get("tab")).toBeNull();

    // The URL names the tab and the category; an unknown category is dropped.
    await page.goto(`/p/${project}/bricks?tab=catalog&category=billing`);
    await expect(page.getByTestId("view-bricks")).toHaveAttribute("data-tab", "catalog", { timeout: 15_000 });
    await expect(page.getByTestId("bricks-category-billing")).toHaveAttribute("aria-pressed", "true");
    const wallet = page.getByTestId("catalog-brick-card-credit-wallet");
    await expect(wallet).toHaveAttribute("data-state", "off");
    await expect(wallet).toContainText("Off");
    await expect(page.getByTestId("catalog-brick-card-core-auth")).toHaveCount(0);
    await checkPage(page);

    // Turn on from the card: the turn-on sheet (story 10.2), one revision, and the card says On.
    const before = await revision(page);
    await page.getByTestId("catalog-brick-enable-credit-wallet").click();
    await expect(page.getByTestId("brick-enable-sheet")).toBeVisible();
    await page.getByTestId("brick-enable-confirm").click();
    await expect(page.getByTestId("brick-enable-sheet")).toHaveCount(0);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${before + 1}`);
    await expect(wallet).not.toHaveAttribute("data-state", "off");
    await expect(wallet.locator("[data-slot=brick-state]")).toHaveText(/On|Needs setup/);

    // Selecting a card puts it in the path and keeps the view; a reload keeps both.
    await page.getByTestId("catalog-brick-card-subscription-plans").click();
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/p/${project}/bricks/subscription-plans`);
    expect(new URL(page.url()).searchParams.get("category")).toBe("billing");
    await expect(page.getByTestId("catalog-brick-card-subscription-plans")).toHaveAttribute("data-selected", "true");
    await expect(page.getByTestId("inspector-brick-detail")).toBeVisible();
    await page.reload();
    await expect(page.getByTestId("catalog-brick-card-subscription-plans")).toHaveAttribute("data-selected", "true", { timeout: 15_000 });
    await expect(page.getByTestId("bricks-category-billing")).toHaveAttribute("aria-pressed", "true");

    // Search lives in the URL too.
    await page.getByTestId("bricks-search-input").fill("wallet");
    await expect.poll(() => new URL(page.url()).searchParams.get("q")).toBe("wallet");
    await expect(page.getByTestId("catalog-brick-card-subscription-plans")).toHaveCount(0);
    await checkPage(page);
  });

  test("a viewer sees the lock and the reason, and no turn-on or turn-off action", async ({ page }) => {
    await signIn(page, "viewer@example.com", "viewerpass123");
    await page.goto("/p/acme-saas/bricks?tab=catalog&category=billing");
    await expect(page.getByTestId("view-bricks")).toHaveAttribute("data-tab", "catalog", { timeout: 15_000 });
    await expect(page.getByTestId("bricks-read-only")).toContainText("Viewers can't change this project.");
    await expect(page.getByTestId("catalog-brick-card-credit-wallet")).toBeVisible();
    await expect(page.locator("[data-testid^=catalog-brick-enable-], [data-testid^=catalog-brick-disable-]")).toHaveCount(0);
    // Story 10.6: a viewer gets the reason, never an Import button.
    await expect(page.getByTestId("import-api-open")).toHaveCount(0);
    await expect(page.getByTestId("import-api-reason")).toContainText("Viewers can't import APIs.");
    await page.getByTestId("catalog-brick-card-credit-wallet").click();
    await expect.poll(() => new URL(page.url()).pathname).toBe("/p/acme-saas/bricks/credit-wallet");
    await checkPage(page);
  });
});
