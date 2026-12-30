// Story 12.15 (fix 2): the sign-in and sign-up screen in the black + platinum design, at desktop and at 390px: black
// ground, no horizontal scroll, axe clean, and a wrong password shown in the danger callout.
import { WEB } from "./addresses.ts";
import { expect, studioTest } from "./studio-test.ts";
import { DESKTOP_VIEWPORT, PHONE_VIEWPORT, expectAxeClean, expectNoHorizontalOverflow } from "./phone-guard.ts";
import { githubPageAnswers } from "./github-stand-in.ts";

const test = studioTest();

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

// Story 14.26: the GitHub button. GitHub's page and its answers to the server are made up (github-stand-in.ts).
test.describe("sign in with GitHub", () => {
  const button = "auth-github-button";

  test("the button signs a person in and goes back to the page they asked for", async ({ page }) => {
    const asked = await githubPageAnswers(page, { code: "person-1" });
    await page.goto(`/sign-in?${new URLSearchParams({ redirect: "/account" })}`);
    await page.getByTestId(button).click();
    await page.waitForURL(`${WEB}/account`);
    await expect(page.getByTestId("auth-screen")).toHaveCount(0);
    expect(asked).toHaveLength(1);
    const me = (await (await page.request.get("/api/auth/me")).json()) as { user: { email: string }; orgs: unknown[] };
    expect([me.user.email, me.orgs.length]).toEqual(["github-1@example.com", 1]);
  });

  for (const [what, answer, says] of [
    ["cancelled on GitHub's page", { error: "access_denied" }, "The sign-in was cancelled."],
    ["refused with an error", { error: "application_suspended" }, "GitHub may not have confirmed your email address."],
    ["with a code GitHub does not take", { code: "unknown" }, "GitHub may not have confirmed your email address."],
  ] as const) {
    test(`${what}: back on the sign-in page, which says so once`, async ({ page }) => {
      await githubPageAnswers(page, answer);
      await page.goto(`/sign-in?${new URLSearchParams({ redirect: "/account" })}`);
      await page.getByTestId(button).click();
      await expect(page.getByTestId("auth-error")).toContainText(says, { timeout: 15_000 });
      await expect(page.getByTestId("auth-error")).toContainText("Couldn't sign you in with GitHub.");
      await expect(page).toHaveURL(`${WEB}/sign-in?redirect=%2Faccount`);
      expect((await page.request.get("/api/auth/me")).status()).toBe(401);
      await expectAxeClean(page, "sign-in after GitHub");
      await page.reload();
      await expect(page.getByTestId(button)).toBeVisible();
      await expect(page.getByTestId("auth-error")).toHaveCount(0);
    });
  }

  test("a sign-in that cannot start says why, and one Studio does not have is not offered", async ({ page }) => {
    await page.route("**/api/auth/sign-in/social", (route) =>
      route.fulfill({ status: 404, json: { code: "PROVIDER_NOT_FOUND", message: "Provider not found" } }),
    );
    await page.goto("/sign-in");
    await page.getByTestId(button).click();
    await expect(page.getByTestId("auth-error")).toContainText("Provider not found");
    await page.route("**/api/auth/methods", (route) => route.fulfill({ json: { social: [] } }));
    const answered = page.waitForResponse("**/api/auth/methods");
    await page.reload();
    await answered;
    await expect(page.getByTestId("auth-submit-button")).toBeVisible();
    await expect(page.getByTestId(button)).toHaveCount(0);
  });
});
