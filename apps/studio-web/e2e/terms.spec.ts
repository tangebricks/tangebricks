// Story 16.9: the terms on the sign-up form, and the page that asks somebody who has an account. The settings are made up here
// in the answers of the server; what the server refuses is in apps/studio-api/test/terms.test.ts.
import { DESKTOP_VIEWPORT, PHONE_VIEWPORT, expectAxeClean, expectNoHorizontalOverflow } from "./phone-guard.ts";
import { expect, studioTest } from "./studio-test.ts";

const test = studioTest();
const TERMS = { url: "https://example.com/terms", version: "2027-01", leastAge: 16, privacyUrl: "https://example.com/privacy" };

for (const [label, viewport] of [
  ["desktop", DESKTOP_VIEWPORT],
  ["390px", PHONE_VIEWPORT],
] as const) {
  test(`accepting the terms at ${label}: at sign-up, then for a new version`, async ({ page }) => {
    const shot = (name: string) =>
      process.env.TERMS_SHOTS ? page.screenshot({ path: `${process.env.TERMS_SHOTS}/${name}-${label}.png`, fullPage: true }) : null;
    const clean = async (name: string) => {
      await expectNoHorizontalOverflow(page, `${name} ${label}`);
      await expectAxeClean(page, `${name} ${label}`);
      await shot(name);
    };
    await page.setViewportSize(viewport);
    await page.route("**/api/auth/methods", (route) => route.fulfill({ json: { social: ["github"], terms: TERMS, privacyUrl: TERMS.privacyUrl } }));
    await page.goto("/sign-in");
    await expect(page.getByTestId("terms-links").getByRole("link")).toHaveCount(2);
    await page.getByTestId("auth-tab-signup").click();
    const box = page.getByRole("checkbox", { name: "I am at least 16 and I accept the terms" });
    await expect(box).not.toBeChecked();
    await clean("sign-up");
    await page.getByTestId("auth-name-input").fill("Terms Reader");
    await page.getByTestId("auth-email-input").fill(`terms-${crypto.randomUUID().slice(0, 8)}@example.test`);
    await page.getByTestId("auth-password-input").fill("Password12345!");
    await page.getByTestId("auth-submit-button").click();
    await expect(page.getByTestId("auth-error")).toContainText("tick the box");
    // By keyboard, as somebody without a mouse does it.
    await box.focus();
    await page.keyboard.press("Space");
    const sent = page.waitForRequest("**/api/auth/sign-up/email");
    await page.getByTestId("auth-submit-button").click();
    expect((await sent).headers()["x-terms-accepted"]).toBe("2027-01");
    await expect(page.getByTestId("auth-screen")).toHaveCount(0, { timeout: 15_000 });

    await page.route("**/api/auth/me", async (route) => {
      const answer = await route.fetch();
      const me = (await answer.json()) as { user: object };
      await route.fulfill({ response: answer, json: { ...me, user: { ...me.user, acceptTerms: { ...TERMS, version: "2027-02" } } } });
    });
    await page.reload();
    const ask = page.getByTestId("accept-terms");
    await expect(ask).toBeVisible({ timeout: 15_000 });
    await clean("accept");
    // Their data and the way out are there without accepting.
    await ask.getByTestId("open-account").click();
    await expect(page.getByTestId("account-page")).toBeVisible();
    await page.goto("/");
    await expect(ask).toBeVisible({ timeout: 15_000 });
    await page.getByRole("button", { name: "Look around without accepting" }).click();
    await expect(ask).toHaveCount(0);
    await expect(page.getByText("You haven't accepted the terms")).toBeVisible();

    await page.reload();
    await expect(ask).toBeVisible({ timeout: 15_000 });
    await ask.getByRole("checkbox").click();
    const accepted = page.waitForRequest("**/api/me/terms");
    await page.getByRole("button", { name: "Accept and continue" }).click();
    expect((await accepted).postDataJSON()).toEqual({ version: "2027-02" });
    await expect(ask).toHaveCount(0);
  });
}
