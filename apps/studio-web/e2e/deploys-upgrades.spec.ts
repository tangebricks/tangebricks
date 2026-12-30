// Story 11.23: the Deploys page's Upgrades section. acme-saas's environment routes are answered as a Studio whose next
// deploy to Preview moves a patch, a minor and two majors (the 6.2 and 6.3 stubs); Production has no deploy. The
// environment chip's Upgrades line opens Deploys at its Upgrades; the list shows each brick's class and notes (as text);
// Review opens the deploy plan sheet at its Upgrades; axe and the tells check pass. A viewer reads the list, with the
// reason instead of Review.
import AxeBuilder from "@axe-core/playwright";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { openEnvironmentMenu, pickProject } from "./shell-helpers.ts";
import { measureTells } from "./tells.ts";
import { MAJORS, stubMajorUpgradeStudio } from "./upgrade-ack-stubs.ts";
import { MARKUP_NOTES, PATCH, stubUpgradeReview } from "./upgrade-review-stubs.ts";

const test = studioTest();

const MAJOR = MAJORS[0];

async function signIn(page: Page, email: string, password: string) {
  await page.goto("/");
  await page.getByTestId("auth-email-input").fill(email);
  await page.getByTestId("auth-password-input").fill(password);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
}

async function stub(page: Page) {
  await stubMajorUpgradeStudio(page);
  await stubUpgradeReview(page);
}

async function checkPage(page: Page, scope: string) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).include(scope).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const serious = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(
    serious.map((v) => v.id),
    JSON.stringify(serious.map((v) => v.nodes.map((n) => [n.target, n.failureSummary]))),
  ).toEqual([]);
  expect(await measureTells(page, scope)).toEqual([]);
}

/** A major and a patch, each with its class and its notes shown as text (the markup never runs). */
async function expectTheList(page: Page) {
  const preview = page.getByTestId("deploys-upgrades-preview");
  const major = preview.getByTestId(`deploys-upgrade-preview-${MAJOR.brick}`);
  await expect(major).toHaveAttribute("data-upgrade-kind", "major", { timeout: 15_000 });
  await expect(major).toContainText("Major");
  await expect(major).toContainText(`${MAJOR.from} → ${MAJOR.to}`);
  await expect(major).toContainText("Needs your acknowledgement before it deploys.");
  await expect(preview.getByTestId(`deploys-upgrade-notes-preview-${MAJOR.brick}`)).toContainText(MARKUP_NOTES);
  const patch = preview.getByTestId(`deploys-upgrade-preview-${PATCH.id}`);
  await expect(patch).toHaveAttribute("data-upgrade-kind", "patch");
  await expect(patch).toContainText("Patch");
  await expect(patch).toContainText(`${PATCH.from} → ${PATCH.to}`);
  await expect(preview.getByTestId(`deploys-upgrade-notes-preview-${PATCH.id}`)).toContainText(PATCH.notes);
  await expect(page.getByTestId("deploys-upgrades").locator("script, img")).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __upgradeReviewPwned?: boolean }).__upgradeReviewPwned)).toBeUndefined();
  await expect(page.getByTestId("deploys-upgrades-production")).toContainText("Nothing is deployed to Production yet");
  // Applying stays in the deploy plan.
  await expect(page.getByTestId("deploys-upgrades").getByRole("button", { name: /apply|upgrade now/i })).toHaveCount(0);
}

test.describe("Upgrades on Deploys (story 11.23)", () => {
  test("the chip's Upgrades line opens the list with each class and its notes; Review opens the plan at its Upgrades", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    await stub(page);
    await signIn(page, "alice@example.com", "password12345");
    await pickProject(page, "acme-saas");

    // From the environment chip: Deploys, focused at its Upgrades (the one-shot param is dropped again).
    await openEnvironmentMenu(page);
    const upgrades = page.getByTestId("env-menu-upgrades");
    await expect(upgrades).toHaveAttribute("data-upgrade-kind", "major", { timeout: 15_000 });
    await upgrades.click();
    await expect.poll(() => new URL(page.url()).pathname).toBe("/p/acme-saas/deploys");
    await expect(page.getByTestId("view-deploys")).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
    await expect(page.locator("#deploys-upgrades-heading")).toBeFocused();
    await expect.poll(() => new URL(page.url()).searchParams.get("section")).toBeNull();

    await expectTheList(page);
    await expect(page.getByTestId("deploys-upgrades-preview")).toContainText("4 upgrades");
    await checkPage(page, "[data-testid=view-deploys]");

    // Review: the deploy plan sheet on Preview, at its Upgrades (the review shown and focused).
    const review = page.getByTestId("deploys-upgrades-review-preview");
    await review.click();
    const sheet = page.getByTestId("deploy-plan-sheet");
    await expect(sheet).toBeVisible();
    await expect(sheet).toHaveAttribute("data-env", "preview");
    const section = sheet.getByTestId("deploy-plan-upgrade-review");
    await expect(section).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => section.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    await expect(section.getByTestId(`deploy-plan-upgrade-review-brick-${PATCH.id}`)).toBeVisible();
    await checkPage(page, "[data-testid=deploy-plan-sheet]");
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(review).toBeFocused();
    expect(pageErrors).toEqual([]);
  });

  // Review fix 1: the deploy applies every upgrade, so the list loads again without them and its Review goes; closing the
  // sheet puts focus on Preview's Upgrades, not on the page's body.
  test("after a deploy that applies every upgrade, closing the sheet puts focus on that environment's Upgrades", async ({ page }) => {
    const sent = await stubMajorUpgradeStudio(page);
    const deployed = () => sent.some((r) => r.route === "deploy" && !r.refused);
    await page.route(/\/api\/projects\/acme-saas\/environments\/(preview|production)\/upgrades(\?.*)?$/, (route) =>
      route.fulfill({
        json: {
          project: "acme-saas",
          envName: /\/environments\/(preview|production)\//.exec(route.request().url())![1],
          catalogVersion: "f".repeat(64),
          deployed: { buildHash: "a".repeat(64), revision: deployed() ? 9 : 8 },
          upgradeAvailable: !deployed(),
          highest: deployed() ? null : "major",
          bricks: deployed() ? [] : MAJORS.map((m) => ({ id: m.brick, from: m.from, to: m.to, kind: "major" })),
          requiresAcknowledgement: deployed() ? [] : MAJORS.map((m) => m.acknowledge),
        },
      }),
    );
    await signIn(page, "alice@example.com", "password12345");
    await pickProject(page, "acme-saas");
    await page.goto("/p/acme-saas/deploys?section=upgrades");
    const review = page.getByTestId("deploys-upgrades-review-preview");
    await expect(review).toBeVisible({ timeout: 15_000 });
    await review.click();
    const sheet = page.getByTestId("deploy-plan-sheet");
    await expect(sheet).toBeVisible();
    for (const m of MAJORS) await sheet.getByTestId(`deploy-plan-upgrade-ack-checkbox-${m.brick}`).check();
    await sheet.getByTestId("deploy-plan-upgrade-ack-confirm").click();
    await expect(sheet.getByTestId("deploy-plan-counts")).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("deploy-plan-deploy").click();
    await expect(sheet).toHaveAttribute("data-state", "deployed", { timeout: 15_000 });
    // behind the sheet, the list has loaded again: nothing left to upgrade, and no Review
    await expect(page.getByTestId("deploys-upgrades-preview")).toContainText("Every brick in Preview is on its latest version.", { timeout: 15_000 });
    await expect(review).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(page.locator("#deploys-upgrades-preview-heading")).toBeFocused();
  });

  test("a viewer reads the list from the chip, with the reason and no Review", async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const viewer = await context.newPage();
    try {
      await stub(viewer);
      await signIn(viewer, "viewer@example.com", "viewerpass123");
      await pickProject(viewer, "acme-saas");
      await openEnvironmentMenu(viewer);
      const upgrades = viewer.getByTestId("env-menu-upgrades");
      await expect(upgrades).toHaveAttribute("data-upgrade-kind", "major", { timeout: 15_000 });
      await expect(upgrades).not.toHaveAttribute("aria-disabled", "true");
      await upgrades.click();
      await expect.poll(() => new URL(viewer.url()).pathname).toBe("/p/acme-saas/deploys");
      await expect(viewer.getByTestId("view-deploys")).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
      await expectTheList(viewer);
      await expect(viewer.getByTestId("deploys-upgrades-read-only")).toHaveText("Viewers can't deploy. Ask an owner, admin or builder.");
      await expect(viewer.locator("[data-testid^=deploys-upgrades-review-]")).toHaveCount(0);
      await checkPage(viewer, "[data-testid=view-deploys]");
    } finally {
      await context.close();
    }
  });
});
