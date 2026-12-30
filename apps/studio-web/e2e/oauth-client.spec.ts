// Story 14.41: an app without an OAuth client offers no sign-in; its owner adds one with the keyboard on a 390 px wide page,
// and signs in with it. Axe and the tells check run on the sheet.
import AxeBuilder from "@axe-core/playwright";
import { expect, studioTest } from "./studio-test.ts";
import { ownOAuthClient } from "./oauth-client.ts";
import { currentProject, newProject } from "./shell-helpers.ts";
import { measureTells } from "./tells.ts";

const test = studioTest();

test("an owner sets up an app's client by keyboard at 390 px, then the sign-in uses it", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("/");
  await page.getByTestId("auth-email-input").fill("alice@example.com");
  await page.getByTestId("auth-password-input").fill("password12345");
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
  await newProject(page);
  const project = await currentProject(page);
  await ownOAuthClient(page, project, "discord", "DELETE");

  await page.goto(`/p/${project}/connections`);
  await page.getByTestId("connect-app-button").click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId("connect-app-row-discord")).toContainText("Needs a client from the app");
  await expect(page.getByTestId("connect-app-discord")).toHaveCount(0);
  await page.getByTestId("connect-app-client-discord").focus();
  await page.keyboard.press("Enter");

  const form = page.getByTestId("oauth-client-form");
  await expect(form).toContainText(`${new URL(page.url()).origin}/api/connections/oauth/discord/callback`);
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).include("[role=dialog]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(axe.violations.map((v) => [v.id, v.nodes.map((n) => n.target)])).toEqual([]);
  expect(await measureTells(page, "[role=dialog]")).toEqual([]);
  // The page behind keeps its desktop layout when a window is narrowed (src/phone/use-phone.ts); the sheet itself must fit.
  expect(await page.getByRole("dialog").evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  const box = await form.boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(390);

  await page.getByTestId("oauth-client-id").focus();
  await page.keyboard.type("discord-client-e2e");
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("oauth-client-secret")).toBeFocused();
  await page.keyboard.type("discord-secret-e2e");
  await page.keyboard.press("Enter");
  await expect(form).toHaveCount(0);

  await page.getByTestId("connect-app-discord").click();
  const address = new URL((await page.getByTestId("oauth-continue-link").getAttribute("href")) ?? "");
  expect(address.searchParams.get("client_id")).toBe("discord-client-e2e");
  await ownOAuthClient(page, project, "discord", "DELETE");
});
