// Story 11.18: deleting a project from Settings' Danger zone, against the e2e backend. The owner opens a fresh project's
// Danger zone: it says what Studio deletes, that it has no finished deploy on Cloudflare (the project was never deployed)
// and that a deployed app keeps its own secrets and sign-ins; Delete project stays off until the slug is typed exactly;
// once it is, the project is deleted and Studio lands on the org's project list, where the project is no longer listed
// and its page is gone. Axe and the tells check pass on the Danger zone and on the project list. (The API refusals, the
// purge and the running-deploy check are studio-api's project-delete.test.ts.)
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

test.describe("Settings, Danger zone (story 11.18)", () => {
  test("deletes the project only after its slug is typed, and lands on the org's project list without it", async ({ page }) => {
    test.setTimeout(180_000);
    const orgs = (await e2eOwnerApi("/api/orgs", undefined, "GET")).body as { orgs?: Array<{ id: string; slug?: string }> };
    const acme = orgs.orgs?.find((o) => o.slug === "acme") ?? orgs.orgs?.[0];
    const orgId = acme!.id;
    const project = `doomed-${crypto.randomUUID().slice(0, 8)}`;
    const created = await e2eOwnerApi(`/api/orgs/${encodeURIComponent(orgId)}/projects`, { project });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    await signIn(page);
    await page.goto(`/p/${project}/settings?section=danger`);
    const section = page.getByTestId("settings-danger");
    await expect(section).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
    await expect(page.getByTestId("settings-danger-kept")).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
    await expect(section).toContainText("Secrets and connections saved for this project");
    await expect(section).toContainText("Studio has no finished deploy of this project to your Cloudflare account");
    await expect(section).toContainText("aren't revoked at the provider");
    await checkPage(page, "[data-testid=view-settings]");

    // Off until the slug is typed exactly.
    const button = page.getByTestId("settings-danger-delete");
    const confirm = page.getByTestId("settings-danger-confirm");
    await expect(button).toHaveAttribute("aria-disabled", "true");
    await confirm.fill(project.toUpperCase());
    await expect(button).toHaveAttribute("aria-disabled", "true");
    await button.click({ force: true });
    await page.waitForTimeout(500);
    expect(new URL(page.url()).pathname).toBe(`/p/${project}/settings`);

    await confirm.fill(project);
    await expect(button).not.toHaveAttribute("aria-disabled", "true");
    await button.click();

    // The org's project list, without the deleted project.
    await expect.poll(() => new URL(page.url()).pathname, { timeout: 15_000 }).toBe(`/o/${orgId}/projects`);
    const list = page.getByTestId("view-projects");
    await expect(list).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId(`projects-item-${project}`)).toHaveCount(0);
    await expect(page.getByTestId("project-switcher")).not.toHaveAttribute("data-project", project);
    await checkPage(page, "[data-testid=view-projects]");

    // Studio no longer has it.
    const gone = await e2eOwnerApi(`/api/projects/${project}`, undefined, "GET");
    expect(gone.status).toBe(404);
  });
});
