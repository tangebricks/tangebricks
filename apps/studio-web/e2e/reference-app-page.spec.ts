// Story 14.21: the reference app's own page (presets/reference-ai-saas/public), served here with made-up answers from its
// API. Forms it hides are hidden, and a refused provider sign-in says what to do.
import { readFile } from "node:fs/promises";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";

const test = studioTest();

test.use({ extraHTTPHeaders: {} });

const APP = "http://reference-app.test";
const TYPES: Record<string, string> = { html: "text/html", js: "text/javascript", css: "text/css" };

async function open(page: Page, path = "/") {
  await page.route(`${APP}/**`, async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/api/auth/methods") {
      return route.fulfill({
        json: { profile: "free", passwords: false, emailOtp: true, magicLink: true, passkeys: false, social: ["github"], turnstileSiteKey: null },
      });
    }
    if (pathname === "/api/auth/email-otp/send-verification-otp") return route.fulfill({ json: { success: true } });
    if (pathname.startsWith("/api/")) return route.fulfill({ status: 401, json: { error: { code: "UNAUTHENTICATED", message: "unauthenticated" } } });
    const file = pathname === "/" ? "index.html" : pathname.slice(1);
    const body = await readFile(new URL(`../../../presets/reference-ai-saas/public/${file}`, import.meta.url)).catch(() => null);
    return body ? route.fulfill({ body, contentType: TYPES[file.split(".").at(-1)!] ?? "text/plain" }) : route.fulfill({ status: 404 });
  });
  await page.goto(APP + path);
  await expect(page.locator("#social")).toBeVisible();
}

test("a form the page has hidden is not shown, and shows when it is its turn", async ({ page }) => {
  await open(page);
  await expect(page.locator("#email-code")).toBeVisible();
  await expect(page.locator("#email-code-verify")).toBeHidden();
  expect(await page.locator("[hidden]:visible").count()).toBe(0);
  await page.locator("#email-code input[type=email]").fill("ada@example.com");
  await page.getByRole("button", { name: "Email me a code" }).click();
  await expect(page.locator("#email-code-verify")).toBeVisible();
  await expect(page.locator("#email-code")).toBeHidden();
});

test("a provider sign-in refused for a user with two-factor on says to link it while signed in", async ({ page }) => {
  await open(page, "/?error=link_while_signed_in");
  await expect(page.locator("#status")).toHaveText(/Sign in another way first, then link it from your account\./);
  await expect(page).toHaveURL(`${APP}/`);
  await open(page, "/?error=email_not_verified");
  await expect(page.locator("#status")).not.toHaveText(/link it/);
});
