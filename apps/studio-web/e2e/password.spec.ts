// Story 16.9: a forgotten password on the sign-in page, and changing it on the account page. The test server sends no email, so
// the answers for the forgotten one are made up here; apps/studio-api/test/password.test.ts has the server's part of it.
import { DESKTOP_VIEWPORT, PHONE_VIEWPORT, expectAxeClean, expectNoHorizontalOverflow } from "./phone-guard.ts";
import { expect, studioTest } from "./studio-test.ts";

const test = studioTest();
const OLD = "Password12345!";
const NEW = "Another-password-1";

for (const [label, viewport] of [
  ["desktop", DESKTOP_VIEWPORT],
  ["390px", PHONE_VIEWPORT],
] as const) {
  test(`a forgotten password, then changing it, at ${label}`, async ({ page, browser, baseURL }) => {
    const clean = async (name: string) => {
      await expectNoHorizontalOverflow(page, `${name} ${label}`);
      await expectAxeClean(page, `${name} ${label}`);
      if (process.env.PASSWORD_SHOTS) await page.screenshot({ path: `${process.env.PASSWORD_SHOTS}/${name}-${label}.png`, fullPage: true });
    };
    await page.setViewportSize(viewport);
    const email = `password-${crypto.randomUUID().slice(0, 8)}@example.test`;
    const other = await browser.newContext({ baseURL: baseURL! });
    const made = await other.request.post("/api/auth/sign-up/email", { data: { email, name: "Pat", password: OLD } });
    expect(made.ok(), await made.text()).toBe(true);

    await page.goto("/sign-in");
    await page.getByTestId("auth-forgot").click();
    await expect(page.getByTestId("auth-lead")).toContainText("can't send email");
    await page.route("**/api/auth/methods", (route) => route.fulfill({ json: { social: [], passwordReset: true } }));
    await page.route("**/api/password/*", (route) => route.fulfill({ status: 202, json: { ok: true } }));
    await page.reload();
    await page.getByTestId("auth-email-input").fill(email);
    await clean("sign-in");
    await page.getByTestId("auth-forgot").click();
    await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
    await clean("forgot");
    await page.getByTestId("forgot-submit").click();
    await expect(page.getByTestId("auth-lead")).toContainText(email);
    await clean("code");
    await page.getByTestId("forgot-code").fill("12345678");
    await page.getByTestId("forgot-password").fill(OLD);
    await page.getByTestId("forgot-submit").click();
    await expect(page.getByTestId("password-changed")).toBeVisible();

    await page.goto(`/sign-in?${new URLSearchParams({ redirect: "/account" })}`);
    await page.getByTestId("auth-email-input").fill(email);
    await page.getByTestId("auth-password-input").fill(OLD);
    await page.getByTestId("auth-submit-button").click();
    await expect(page.getByTestId("password-form")).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("password-current").fill("not-the-password");
    await page.getByTestId("password-new").fill(NEW);
    await page.getByTestId("password-submit").click();
    const answer = page.getByTestId("password-answer");
    await expect(answer).toContainText("That is not your password now.");
    await expect(answer).toBeFocused();
    expect((await other.request.get("/api/auth/me")).status()).toBe(200);
    await page.getByTestId("password-current").fill(OLD);
    await page.getByTestId("password-submit").click();
    await expect(answer).toContainText("Your password is changed.");
    await clean("changed");
    expect((await other.request.get("/api/auth/me")).status()).toBe(401);
    await page.reload();
    await expect(page.getByTestId("password-form")).toBeVisible({ timeout: 15_000 });
    await other.close();
  });
}
