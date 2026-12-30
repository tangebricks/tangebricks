import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { offerCloudflareSignIn, standInCloudflarePage } from "./cloudflare-stand-in.ts";
import { newProject, pickTemplate } from "./shell-helpers.ts";
import { expect, studioTest } from "./studio-test.ts";

// Story 16.6: connecting Cloudflare by signing in there, through a real Studio with a stand-in for Cloudflare. The Studio of
// every other spec has no sign-in: connect-cloudflare.spec.ts shows that its sheet is as it was.
offerCloudflareSignIn();
const test = studioTest();

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByTestId("auth-email-input").fill("alice@example.com");
  await page.getByTestId("auth-password-input").fill("password12345");
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
}

/** Axe on the open sheet, one step at a time. */
async function axeSheet(page: Page, step: string) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).include("[data-slot=sheet]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(
    axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => [v.id, v.nodes.map((n) => n.target)]),
    step,
  ).toEqual([]);
}

test("story 16.6: Deploy with no account leads to Cloudflare and back to the page it began on; the chosen account is connected and the plan uses it", async ({
  page,
}) => {
  test.setTimeout(120_000);
  let code = "two";
  const asked = await standInCloudflarePage(page, () => code);
  await signIn(page);
  await newProject(page);
  await pickTemplate(page, "AI Credits SaaS");
  await expect(page.getByTestId("deploy-button")).not.toHaveAttribute("aria-disabled", "true", { timeout: 30_000 });
  const start = page.url();

  await page.getByTestId("deploy-button").click();
  await page.getByTestId("deploy-plan-connect-cloudflare").click();
  await expect(page.getByTestId("view-connections")).toBeVisible();
  await expect(page.getByTestId("cf-sign-in-way")).toBeVisible();
  await expect(page.getByTestId("cf-token-input")).toHaveCount(0);
  await axeSheet(page, "the sign-in way");

  // Cancelled at Cloudflare: said over the page the person started from, with nothing of the return in the address.
  await page.getByTestId("cf-sign-in-button").click();
  await page.locator("#cancel").click();
  await expect(page.getByTestId("cf-verification-error")).toContainText("Cloudflare is not connected");
  expect(page.url()).toBe(start);

  await page.getByTestId("cf-sign-in-button").click();
  await page.locator("#allow").click();
  const choice = page.getByTestId("choose-cloudflare-account-sheet");
  await expect(choice).toHaveAttribute("data-state", "ready");
  expect(page.url()).toBe(start);
  expect(asked).toHaveLength(2);
  await axeSheet(page, "the choice");

  // A reload brings the choice back; then the account is chosen and connected.
  await page.reload();
  await expect(choice).toHaveAttribute("data-state", "ready");
  await page.getByTestId("cf-connect-account-button").click();
  await expect(choice).toContainText("Choose an account first.");
  await choice.getByRole("radio", { name: /Acme on Cloudflare/ }).click();
  await page.getByTestId("cf-connect-account-button").click();
  await expect(choice).toHaveAttribute("data-state", "connected");
  await expect(page.getByTestId("cf-connected")).toContainText("Acme on Cloudflare");
  await expect(page.getByTestId("cf-done-button")).toBeFocused();
  await axeSheet(page, "connected");
  await page.getByTestId("cf-done-button").click();
  await expect(choice).toHaveCount(0);

  // Deploy again: the plan for Preview, with this account.
  await page.getByTestId("deploy-button").click();
  const plan = page.getByTestId("deploy-plan-sheet");
  await expect(plan).toHaveAttribute("data-env", "preview");
  await expect(plan).toContainText("The Cloudflare sign-in for Acme on Cloudflare works.");
  await page.keyboard.press("Escape");

  // The account card names the sign-in, and a disconnect Cloudflare does not confirm says so.
  await page.goto(`${start.replace(/\/$/, "").replace(/\/overview$/, "")}/connections`);
  await expect(page.getByTestId("cloudflare-connected-token-hint")).toHaveText("Signing in at Cloudflare");
  await expect(page.getByTestId("cloudflare-connected-account-name")).toHaveText("Acme on Cloudflare");
  expect(await page.content()).not.toContain("e2e-access");
  code = "one-unconfirmed";
  await page.getByTestId("cloudflare-replace-token-button").click();
  await page.getByTestId("cf-sign-in-button").click();
  await page.locator("#allow").click();
  await expect(choice).toHaveAttribute("data-state", "ready");
  await page.getByTestId("cf-connect-account-button").click();
  await expect(choice).toHaveAttribute("data-state", "connected");
  await page.getByTestId("cf-done-button").click();
  await page.getByTestId("cloudflare-disconnect-button").click();
  await page
    .getByRole("alertdialog")
    .or(page.getByRole("dialog"))
    .getByRole("button", { name: /disconnect/i })
    .last()
    .click();
  await expect(page.getByTestId("cf-access-left")).toBeVisible();
});

test("story 16.6: on a phone the choice opens over the phone's page; a radio keeps its size and is still easy to hit", async ({ page }) => {
  await standInCloudflarePage(page, () => "many-unconfirmed");
  await signIn(page);
  await page.goto("/p/acme-saas/connections");
  await page
    .getByTestId("cloudflare-account")
    .getByRole("button", { name: /^Connect/ })
    .first()
    .click();
  await page.getByTestId("cf-sign-in-button").click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("#allow").click();
  await expect(page.getByTestId("choose-cloudflare-account-sheet")).toHaveAttribute("data-state", "ready");
  await expect(page.locator("html")).toHaveAttribute("data-touch", /.*/);

  const radio = page.getByRole("radio").nth(2);
  const box = (await radio.boundingBox())!;
  expect(box.width).toBeLessThan(24);
  // Beside the circle, within the 44px a finger needs.
  await page.mouse.click(box.x + box.width / 2 + 18, box.y + box.height / 2);
  await expect(radio).toHaveAttribute("aria-checked", "true");
  await axeSheet(page, "the choice on a phone");

  const ended = page.waitForRequest((r) => r.method() === "DELETE" && r.url().endsWith("?pending=only"));
  await page.getByTestId("cf-stop-button").click();
  await ended;
  await expect(page.locator("main h1, main h2").first()).toBeFocused();
  // This Cloudflare did not confirm that the access ended.
  await expect(page.getByTestId("cf-access-left-toast").getByTestId("cf-authorizations-link")).toBeVisible();
  // Its text has room beside the link.
  const toast = (await page.getByTestId("cf-access-left-toast").boundingBox())!;
  expect(toast.height).toBeLessThan(260);
});
