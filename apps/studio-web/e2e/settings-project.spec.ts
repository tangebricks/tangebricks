// Story 11.17: Settings' Project and Data retention sections, against the e2e backend. The owner renames a fresh project
// in Settings, reloads and sees the name in the project switcher (the slug unchanged in the URL and read-only in
// Settings), changes the log retention in Settings and sees it saved after a reload, and finds that History has no
// retention tab, links to Settings, and sends an old `?tab=retention` link there. Axe and the tells check pass on both
// sections. (The API refusing an agent's rename is studio-api's project-name.test.ts.) The project is this test's own,
// named uniquely, as other specs' projects are.
import AxeBuilder from "@axe-core/playwright";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { e2eOwnerApi } from "./project-token.ts";
import { measureTells } from "./tells.ts";

const test = studioTest();

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByTestId("auth-email-input").fill("alice@example.com");
  await page.getByTestId("auth-password-input").fill("password12345");
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
}

async function checkPage(page: Page) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).include("[data-testid=view-settings]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const serious = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(
    serious.map((v) => v.id),
    JSON.stringify(serious.map((v) => v.nodes.map((n) => [n.target, n.failureSummary]))),
  ).toEqual([]);
  expect(await measureTells(page, "[data-testid=view-settings]")).toEqual([]);
}

test.describe("Settings, Project and Data retention (story 11.17)", () => {
  test("renames the project and sees it in the switcher after a reload, the slug read-only; saves log retention; History links to Settings", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const orgs = (await e2eOwnerApi("/api/orgs", undefined, "GET")).body as { orgs?: Array<{ id: string; slug?: string }> };
    const acme = orgs.orgs?.find((o) => o.slug === "acme") ?? orgs.orgs?.[0];
    const project = `named-${crypto.randomUUID().slice(0, 8)}`;
    const created = await e2eOwnerApi(`/api/orgs/${encodeURIComponent(acme!.id)}/projects`, { project });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    await signIn(page);
    await page.goto(`/p/${project}/settings?section=project`);
    const section = page.getByTestId("settings-project");
    await expect(section).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
    await expect(page.getByTestId("project-switcher-name")).toHaveText(project);

    // The slug: read-only, with why it can't change.
    const slug = page.getByTestId("settings-project-slug");
    await expect(slug).toHaveValue(project);
    await expect(slug).toHaveAttribute("readonly", "");
    await expect(section).toContainText("so it can't change");
    await checkPage(page);

    // Rename it.
    const name = page.getByTestId("settings-project-name");
    await name.fill("  Billing app <b>beta</b>  ");
    await name.press("Enter");
    await expect(page.getByTestId("project-switcher-name")).toHaveText("Billing app <b>beta</b>", { timeout: 15_000 });
    await expect(name).toHaveValue("Billing app <b>beta</b>");

    // After a reload, the switcher reads the name from the server; the slug (the URL) is unchanged.
    await page.reload();
    await expect(page.getByTestId("project-switcher-name")).toHaveText("Billing app <b>beta</b>", { timeout: 15_000 });
    await expect(page.getByTestId("project-switcher")).toHaveAttribute("data-project", project);
    await expect(page.getByTestId("project-switcher").locator("b")).toHaveCount(0);
    expect(new URL(page.url()).pathname).toBe(`/p/${project}/settings`);
    await expect(page.getByTestId("settings-project-slug")).toHaveValue(project);

    // Data retention: change the log retention and see it saved after a reload.
    await page.locator("[data-testid=view-settings]").getByRole("tab", { name: "Data retention" }).click();
    await expect.poll(() => new URL(page.url()).searchParams.get("section")).toBe("retention");
    const telemetry = page.getByTestId("retention-telemetry-days-input");
    await expect(telemetry).toBeEnabled({ timeout: 15_000 });
    await telemetry.fill("12");
    await page.getByTestId("retention-settings-save-button").click();
    await expect(page.getByTestId("retention-save-status")).toHaveText("Retention and redaction settings saved.", { timeout: 15_000 });
    await page.reload();
    await expect(page.getByTestId("retention-telemetry-days-input")).toHaveValue("12", { timeout: 15_000 });
    await checkPage(page);

    // History: no retention tab, and a link to Settings' Data retention.
    await page.goto(`/p/${project}/history`);
    const history = page.locator("[data-testid=view-history]");
    await expect(history).toBeVisible({ timeout: 15_000 });
    await expect(history.getByRole("tab", { name: "Timeline" })).toBeVisible();
    await expect(history.getByRole("tab", { name: "Data retention" })).toHaveCount(0);
    await page.getByTestId("history-retention-settings-link").click();
    await expect.poll(() => `${new URL(page.url()).pathname}${new URL(page.url()).search}`).toBe(`/p/${project}/settings?section=retention`);
    await expect(page.getByTestId("retention-settings-panel")).toBeVisible();

    // An old link to History's retention tab opens Settings' Data retention.
    await page.goto(`/p/${project}/history?tab=retention`);
    await expect.poll(() => `${new URL(page.url()).pathname}${new URL(page.url()).search}`).toBe(`/p/${project}/settings?section=retention`);
    await expect(page.getByTestId("retention-telemetry-days-input")).toHaveValue("12", { timeout: 15_000 });
  });
});
