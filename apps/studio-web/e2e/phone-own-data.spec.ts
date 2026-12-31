// Story 16.8: the download on a phone, in both engines: a file is saved, and a refusal is read on the page.
import { expect, studioTest } from "./studio-test.ts";

const test = studioTest();

test("a phone saves the file, and reads a refusal in words", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const email = `phone-${crypto.randomUUID().slice(0, 8)}@example.test`;
  expect((await page.request.post("/api/auth/sign-up/email", { data: { email, name: "Phone", password: "Password12345!" } })).ok()).toBe(true);
  await page.goto("/");
  await page.getByTestId("phone-account-trigger").click();
  await page.getByTestId("phone-account-own").click();
  const file = page.waitForEvent("download");
  await page.getByTestId("download-start").click();
  expect((await file).suggestedFilename()).toMatch(/^tangebricks-account-/);
  await expect(page.getByTestId("download-refused")).toHaveCount(0);

  await page.route("**/api/me/export", (route) => route.fulfill({ status: 429, json: { error: { code: "RATE_LIMITED", message: "x" } } }));
  await page.reload();
  await page.getByTestId("download-start").click();
  await expect(page.getByTestId("download-refused")).toContainText("You downloaded many files.");
});
