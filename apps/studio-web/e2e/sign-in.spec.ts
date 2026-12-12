// Story 12.15 (fix 2): the sign-in and sign-up screen in the black + platinum design, at desktop and at 390px: black
// ground, no horizontal scroll, axe clean, and a wrong password shown in the danger callout.
import { expect, test } from "@playwright/test";
import { DESKTOP_VIEWPORT, PHONE_VIEWPORT, expectAxeClean, expectNoHorizontalOverflow } from "./phone-guard.ts";

for (const [label, viewport] of [
  ["desktop", DESKTOP_VIEWPORT],
  ["390px", PHONE_VIEWPORT],
] as const) {
  test(`sign-in and sign-up at ${label}: the design's black ground, axe clean, no overflow, errors in the callout`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto("/sign-in");
    const screen = page.getByTestId("auth-screen");
    await expect(screen).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sign in to Tangebricks Studio");
    await expect(screen).toHaveCSS("background-color", "rgb(0, 0, 0)");
    await expect(page.locator("body")).toHaveCSS("background-color", "rgb(0, 0, 0)");
    await expectNoHorizontalOverflow(page, `sign-in ${label}`);
    await expectAxeClean(page, `sign-in ${label}`);

    await page.getByTestId("auth-email-input").fill("alice@example.com");
    await page.getByTestId("auth-password-input").fill("not-the-password");
    await page.getByTestId("auth-submit-button").click();
    await expect(page.getByTestId("auth-error")).toContainText("Couldn't sign you in.");
    await expectAxeClean(page, `sign-in error ${label}`);

    await page.getByTestId("auth-tab-signup").click();
    await expect(page.getByTestId("auth-error")).toHaveCount(0);
    await expect(page.getByTestId("auth-name-input")).toBeVisible();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Create your Studio account");
    await expectNoHorizontalOverflow(page, `sign-up ${label}`);
    await expectAxeClean(page, `sign-up ${label}`);
  });
}

test("signs in from the restyled screen", async ({ page }) => {
  await page.goto("/sign-in");
  await expect(page.getByTestId("auth-screen")).toBeVisible({ timeout: 15_000 });
  await page.getByTestId("auth-email-input").fill("alice@example.com");
  await page.getByTestId("auth-password-input").fill("password12345");
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("auth-screen")).toHaveCount(0, { timeout: 15_000 });
});
