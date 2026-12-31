import AxeBuilder from "@axe-core/playwright";
import { expect, studioTest } from "./studio-test.ts";
import type { Browser, Page } from "@playwright/test";
import { currentProject, newProject, pickProject } from "./shell-helpers.ts";
import { holdAcmeCloudflareTokens, releaseAcmeCloudflareTokens } from "./acme-cloudflare-tokens.ts";

const test = studioTest();

// Story 11.11's Verify: the Connect Cloudflare sheet (it replaced the legacy wizard modal and ConnectionsView) against the
// fake deploy client. The fake reads a token by its spelling: "..._missing_workers_..." lacks Workers Scripts: Edit, and
// "..._fixed_on_recheck_..." stands for a token the person fixes in Cloudflare after the first check, so the sheet's
// Re-check (which checks the token Studio saved, nothing pasted again) finds it granted. Every id and token is fake.

/**
 * The project's Cloudflare targets as the environments API (what the Deploys page reads) lists them: each environment
 * and its target kind (`preview:byoc`).
 */
async function cloudflareTargets(page: Page, slug: string): Promise<string[]> {
  return page.evaluate(async (project) => {
    const res = await fetch(`/api/projects/${project}/environments`, { credentials: "include" });
    const body = (await res.json()) as { environments?: Array<{ envName: string; target?: { type?: string } }> };
    return (body.environments ?? []).map((e) => `${e.envName}:${e.target?.type ?? "none"}`).sort();
  }, slug);
}

/** Axe on the open sheet, one step at a time. */
async function axeSheet(page: Page, step: string) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).include("[data-slot=sheet]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const serious = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(
    serious.map((v) => v.id),
    `${step}: ${JSON.stringify(serious.map((v) => v.nodes.map((n) => [n.target, n.failureSummary])))}`,
  ).toEqual([]);
}

async function signIn(page: Page, email: string, password: string) {
  await page.goto("/");
  await page.getByTestId("auth-email-input").fill(email);
  await page.getByTestId("auth-password-input").fill(password);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
}

async function asViewer(browser: Browser, path: string) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const viewer = await context.newPage();
  await signIn(viewer, "viewer@example.com", "viewerpass123");
  await viewer.goto(path);
  return { viewer, close: () => context.close() };
}

test.describe("Story 5.2: Guided Connect Cloudflare Wizard & Per-Permission Verifier (Real Backend)", () => {
  // Acme's deploy tokens are shared: each test revokes what it saved (see acme-cloudflare-tokens.ts).
  test.afterEach(releaseAcmeCloudflareTokens);

  test("story 11.11: the Connect Cloudflare sheet walks its three steps, lists a missing permission with its fix link, re-checks the stored token to a pass, and the account card shows it; the targets persist, no token leaks, and a viewer can't open it", async ({
    page,
    browser,
  }) => {
    test.setTimeout(180_000);
    const FIXABLE_TOKEN = "cf_missing_workers_fixed_on_recheck_e2e_9911";
    // No deploy token in Acme while this runs, so the new project has no Cloudflare target.
    await holdAcmeCloudflareTokens({ clean: true });

    // 1. Sign in as owner against real Better Auth + STUDIO_DB, on a new project
    await signIn(page, "alice@example.com", "password12345");
    await newProject(page);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r0");
    const projectSlug = await currentProject(page);
    expect(projectSlug).toMatch(/^project-\d+$/);

    // An empty project has nothing to deploy (story 13.7), so a template goes in first; then Deploy can run.
    await expect(page.getByTestId("deploy-button")).toHaveAttribute("aria-disabled", "true");
    await page.getByTestId("overview-templates").locator('[data-slot="card-open"]').first().click();
    await expect(page.getByTestId("deploy-button")).not.toHaveAttribute("aria-disabled", "true", { timeout: 30_000 });

    // 2. Top bar Deploy -> the sandbox sheet, saying no account is connected (story 13.2) -> Connect Cloudflare:
    // Connections, with the Connect Cloudflare sheet open
    await page.getByTestId("deploy-button").click();
    const sandboxSheet = page.getByTestId("deploy-plan-sheet");
    await expect(sandboxSheet).toHaveAttribute("data-env", "sandbox");
    await page.getByTestId("deploy-plan-connect-cloudflare").click();
    await expect(sandboxSheet).toHaveCount(0);
    await expect(page.getByTestId("view-connections")).toBeVisible();
    await expect(page.getByTestId("cloudflare-account")).toHaveAttribute("data-state", "not-connected");
    await expect(page.getByTestId("cloudflare-account")).toContainText("Your app runs in your own Cloudflare account. Studio never hosts it.");
    await expect(page.getByTestId("cloudflare-connection-status")).toContainText("Not connected");

    const sheet = page.getByRole("dialog", { name: "Connect Cloudflare" });
    await expect(sheet).toBeVisible();
    await expect(sheet).toContainText("Your app runs in your own Cloudflare account. Studio never hosts it.");

    // Step 1: the template link opens Cloudflare's token page with the permissions chosen, and carries no account id
    await expect(sheet.getByText("1. Create a token")).toBeVisible();
    const templateHref = await sheet.getByTestId("cf-create-token-link").getAttribute("href");
    expect(templateHref).toContain("https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=");
    expect(templateHref).toContain("name=Tangebricks+Studio+Deploy");
    expect(templateHref).not.toMatch(/[0-9a-f]{32}/i);
    await expect(sheet.getByTestId("cf-create-token-link")).toHaveAttribute("target", "_blank");
    await expect(sheet.getByTestId("cf-perm-row-workers_scripts_edit")).toContainText("Not checked yet");
    await axeSheet(page, "step 1");

    // Step 2: paste it, into a masked field; the account id field shows no real id
    const tokenInput = sheet.getByTestId("cf-token-input");
    await expect(tokenInput).toHaveAttribute("type", "password");
    expect(await sheet.getByTestId("cf-account-id-input").getAttribute("placeholder")).not.toMatch(/[0-9a-f]{32}/i);
    await tokenInput.fill(FIXABLE_TOKEN);
    await axeSheet(page, "step 2");
    await sheet.getByTestId("cf-verify-submit-button").click();

    // Step 3: the checklist. The missing permission, its plain error and its fix link; the field is empty again
    await expect(sheet.getByTestId("cf-verification-error")).toContainText("That Cloudflare token is missing permissions.");
    await expect(tokenInput).toHaveValue("");
    await expect(sheet.getByTestId("cf-perm-row-account_settings_read")).toContainText("Granted");
    await expect(sheet.getByTestId("cf-perm-row-d1_edit")).toContainText("Granted");
    const missingRow = sheet.getByTestId("cf-perm-row-workers_scripts_edit");
    await expect(missingRow).toHaveAttribute("data-status", "danger");
    await expect(missingRow).toContainText("Workers Scripts: Edit");
    await expect(missingRow).toContainText("Missing");
    const fixHref = await sheet.getByTestId("cf-fix-link-workers_scripts_edit").getAttribute("href");
    expect(fixHref).toMatch(/^https:\/\/dash\.cloudflare\.com\//);
    await expect(sheet.getByTestId("cf-fix-link-workers_scripts_edit")).toHaveAttribute("target", "_blank");
    // the failing row reads as a failure, not by colour alone: a bordered row with its word
    const rowStyles = await missingRow.evaluate((el) => ({ borderStyle: window.getComputedStyle(el).borderBottomStyle }));
    expect(rowStyles.borderStyle).not.toBe("none");
    await expect(page.getByTestId("cloudflare-connection-status")).toContainText("Not connected");
    await axeSheet(page, "step 3, a permission missing");

    // Re-check: Studio checks the token it saved; nothing is pasted again
    const recheckRequest = page.waitForRequest((r) => r.method() === "POST" && /\/cloudflare-tokens\/[^/]+\/recheck$/.test(r.url()));
    await sheet.getByTestId("cf-recheck-button").click();
    expect((await recheckRequest).postData() ?? "").not.toContain(FIXABLE_TOKEN);
    await expect(sheet.getByTestId("cf-connected")).toContainText("Connected Acme Cloudflare Account.");
    for (const id of ["account_settings_read", "workers_scripts_edit", "d1_edit", "queues_edit"]) {
      await expect(sheet.getByTestId(`cf-perm-row-${id}`)).toHaveAttribute("data-status", "ok");
    }
    await axeSheet(page, "step 3, connected");
    await sheet.getByTestId("cf-done-button").click();
    await expect(sheet).toHaveCount(0);

    // The account card shows the result: the account, the token's last 4, and its last check
    await expect(page.getByTestId("cloudflare-connection-status")).toContainText("Connected");
    await expect(page.getByTestId("cloudflare-connected-account-name")).toHaveText("Acme Cloudflare Account");
    await expect(page.getByTestId("cloudflare-connected-token-hint")).toHaveText("••••9911");
    await expect(page.getByTestId("cloudflare-last-check")).toContainText("Every permission granted");
    // preview and production byoc targets were created for the project, as the environments API lists them
    await expect.poll(() => cloudflareTargets(page, projectSlug)).toEqual(["preview:byoc", "production:byoc"]);

    // The connected status: a status dot beside a readable word
    const badgeStyles = await page.getByTestId("cloudflare-connection-status").evaluate((el) => {
      const dot = el.querySelector("[data-slot=status-dot]");
      const cs = window.getComputedStyle(el);
      return { hasDot: Boolean(dot), fontWeight: Number(cs.fontWeight) || 400, display: cs.display };
    });
    expect(badgeStyles.hasDot).toBe(true);
    expect(badgeStyles.display).not.toBe("none");
    expect(badgeStyles.fontWeight).toBeGreaterThanOrEqual(400);

    // Reload (F5): the connected account and the preview/production targets persist from STUDIO_DB
    await page.reload();
    await expect(page.getByTestId("studio-shell")).toBeVisible();
    await pickProject(page, projectSlug);
    await page.getByTestId("sidebar-item-connections").click();
    await expect(page.getByTestId("cloudflare-connection-status")).toContainText("Connected");
    await expect(page.getByTestId("cloudflare-connected-account-name")).toHaveText("Acme Cloudflare Account");
    await page.getByTestId("sidebar-item-deploys").click();
    await expect(page.getByTestId("view-deploys")).toBeVisible();
    await expect(page.getByTestId("deploys-env-card-preview")).toBeVisible();
    await expect(page.getByTestId("deploys-env-card-production")).toBeVisible();
    expect(await cloudflareTargets(page, projectSlug)).toEqual(["preview:byoc", "production:byoc"]);

    // Zero plaintext token leakage: not in the DOM, not in storage
    expect(await page.content()).not.toContain(FIXABLE_TOKEN);
    const stored = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]));
    expect(stored).not.toContain(FIXABLE_TOKEN);

    // A viewer: no Connect, Replace token, Re-check or Disconnect, and the shell's open event opens no sheet
    const { viewer, close } = await asViewer(browser, `/p/${projectSlug}/connections`);
    await expect(viewer.getByTestId("view-connections")).toBeVisible({ timeout: 15_000 });
    // The account's name and the token's last characters are for owners and admins (story 14.15).
    await expect(viewer.getByTestId("cloudflare-connected-account-name")).toHaveText(/^Account [0-9a-f]{6}$/);
    await expect(viewer.getByTestId("cloudflare-connected-token-hint")).toHaveText("Shown to owners and admins");
    expect(
      await viewer
        .locator(
          ["connect-cloudflare-button", "cloudflare-recheck-button", "cloudflare-replace-token-button", "cloudflare-disconnect-button"]
            .map((id) => `[data-testid=${id}]`)
            .join(", "),
        )
        .count(),
    ).toBe(0);
    await viewer.evaluate(() => window.dispatchEvent(new CustomEvent("studio:open-cf-wizard")));
    await viewer.waitForTimeout(300);
    await expect(viewer.getByRole("dialog", { name: "Connect Cloudflare" })).toHaveCount(0);
    await expect(viewer.getByTestId("connect-cloudflare-sheet")).toHaveCount(0);
    await close();
  });
});
