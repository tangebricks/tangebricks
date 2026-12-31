// Story 11.3: the deploy plan sheet, against the e2e backend (its fake deploy client). The top bar's Deploy opens the plan
// for Preview: the create, change and remove counts; "Before you deploy" with a missing secret and its inline fix, and
// the Cloudflare token line showing the token's last real check (Re-check asks again); what changes and the SQL. Deploy
// shows the progress, and the Preview card the new revision. Overview's "Deploy n changes" and the Deploys cards open
// the same sheet; the Sandbox card's has no token line. A viewer can't open it from any of them, no "4/4" renders
// anywhere, and axe and the tells check pass with the sheet open.
import AxeBuilder from "@axe-core/playwright";
import { expect, studioTest } from "./studio-test.ts";
import type { Browser, Page } from "@playwright/test";
import { holdAcmeCloudflareTokens, releaseAcmeCloudflareTokens } from "./acme-cloudflare-tokens.ts";
import { e2eOwnerApi } from "./project-token.ts";
import { currentProject, newProject } from "./shell-helpers.ts";
import { measureTells } from "./tells.ts";

const test = studioTest();

async function signIn(page: Page, email: string, password: string) {
  await page.goto("/");
  await page.getByTestId("auth-email-input").fill(email);
  await page.getByTestId("auth-password-input").fill(password);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
}

/** Axe and the tells check on the open sheet. */
async function checkSheet(page: Page) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).include("[data-slot=sheet]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const serious = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(
    serious.map((v) => v.id),
    JSON.stringify(serious.map((v) => v.nodes.map((n) => [n.target, n.failureSummary]))),
  ).toEqual([]);
  expect(await measureTells(page, "[data-slot=sheet]")).toEqual([]);
}

async function asViewer(browser: Browser, path: string) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const viewer = await context.newPage();
  await signIn(viewer, "viewer@example.com", "viewerpass123");
  await viewer.goto(path);
  return { viewer, close: () => context.close() };
}

test.describe("Deploy plan sheet (story 11.3)", () => {
  // Acme's deploy tokens are shared: each test revokes what it saved (see acme-cloudflare-tokens.ts).
  test.afterEach(releaseAcmeCloudflareTokens);

  test("plans Preview from the top bar with honest checks, deploys it, and no viewer can open it", async ({ page, browser }) => {
    test.setTimeout(240_000);
    await signIn(page, "alice@example.com", "password12345");
    await newProject(page);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r0");
    const project = await currentProject(page);

    // Integration connections needs the PX_CONN_KEY secret, which nobody set yet.
    const seeded = await e2eOwnerApi(`/api/projects/${project}/ops`, {
      summary: "Connections",
      ops: [
        { opId: "p-1", type: "enable_brick", brickId: "multi-workspace", config: {} },
        { opId: "p-2", type: "enable_brick", brickId: "integration-connections", config: {} },
      ],
    });
    expect(seeded.status, JSON.stringify(seeded.body)).toBeLessThan(300);
    const orgs = (await e2eOwnerApi("/api/orgs", undefined, "GET")).body as { orgs?: Array<{ id: string; slug?: string }> };
    const acme = orgs.orgs?.find((o) => o.slug === "acme") ?? orgs.orgs?.[0];
    await holdAcmeCloudflareTokens();
    const saved = await e2eOwnerApi(`/api/orgs/${acme!.id}/cloudflare-tokens/verify-and-save`, {
      token: "cf_scoped_valid_token_e2e_story113_4411",
      accountName: "E2E Story 11.3 Account",
      projectId: project,
    });
    expect(saved.status, JSON.stringify(saved.body)).toBeLessThan(300);

    // The top bar's Deploy opens the plan for Preview.
    await page.goto(`/p/${project}/deploys`);
    await expect(page.getByTestId("view-deploys")).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
    await page.getByTestId("deploy-button").click();
    const sheet = page.getByTestId("deploy-plan-sheet");
    await expect(sheet).toHaveAttribute("data-env", "preview", { timeout: 15_000 });
    await expect(sheet).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
    await expect(page.getByRole("dialog", { name: "Deploy to Preview" })).toBeVisible();

    // The counts.
    const counts = page.getByTestId("deploy-plan-counts");
    await expect(counts).toContainText("Will create");
    await expect(counts).toContainText("Will change");
    await expect(counts).toContainText("Will remove");

    // The missing secret, in plain words, with its inline fix; the footer says why Deploy waits.
    const secret = page.getByTestId("deploy-plan-check-secret-PX_CONN_KEY");
    await expect(secret).toContainText("needs the secret PX_CONN_KEY.");
    await expect(secret).toContainText("Missing");
    await expect(page.getByTestId("deploy-plan-reason")).toHaveText("Fix the checks marked Blocked or Missing to deploy");
    await expect(page.getByTestId("deploy-plan-deploy")).toBeDisabled();

    // The token line: the token's last real check (saved just now), never a fixed "4/4".
    const token = page.getByTestId("deploy-plan-token-line");
    await expect(token).toContainText("The Cloudflare token for E2E Story 11.3 Account (ending 4411) works.");
    await expect(token).toContainText(/Last checked (just now|\d+ min ago)/);
    await page.getByTestId("deploy-plan-token-recheck").click();
    await expect(token).toContainText("Last checked just now");
    await expect(page.locator("body")).not.toContainText("4/4");

    // What changes, as plain resources, and the SQL in a code well.
    const plan = page.getByRole("region", { name: "The deploy plan" });
    await expect(plan).toContainText("App code");
    await expect(plan).toContainText("Database");
    await expect(plan.getByLabel(/^SQL of /).first()).toContainText(/CREATE TABLE/i);
    await checkSheet(page);

    // The inline fix: the secret is added, the plan is asked again, and Deploy is ready.
    await page.getByTestId("deploy-plan-secret-input-PX_CONN_KEY").fill(`k_${"3".repeat(32)}`);
    await page.getByTestId("deploy-plan-secret-save-PX_CONN_KEY").click();
    await expect(secret).toContainText("is set", { timeout: 15_000 });
    await expect(page.getByTestId("deploy-plan-reason")).toHaveText(/^Deploys revision r\d+ to Preview\.$/);

    // Deploy: the progress, then the server's steps, and the Preview card runs the new revision.
    await page.getByTestId("deploy-plan-deploy").click();
    const progress = page.getByTestId("deploy-plan-progress");
    await expect(progress).toBeVisible();
    await expect(sheet).toHaveAttribute("data-state", "deployed", { timeout: 60_000 });
    await expect(progress).toContainText(/Preview now runs revision r\d+\./);
    const revision = (await progress.textContent())!.match(/Preview now runs revision (r\d+)\./)![1]!;
    await checkSheet(page);
    await page.getByTestId("deploy-plan-cancel").click();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByTestId("deploys-env-revision-preview")).toHaveText(revision, { timeout: 15_000 });

    // The Deploys card's Deploy opens the same sheet; the Sandbox card's has no token line.
    await page.getByTestId("deploys-env-deploy-production").click();
    await expect(sheet).toHaveAttribute("data-env", "production");
    await page.getByTestId("deploy-plan-cancel").click();
    await expect(sheet).toHaveCount(0);
    await page.getByTestId("deploys-env-deploy-sandbox").click();
    await expect(sheet).toHaveAttribute("data-env", "sandbox");
    await expect(page.getByTestId("deploy-plan-sandbox-note")).toContainText("Studio doesn't plan sandbox deploys");
    await expect(page.getByTestId("deploy-plan-token-line")).toHaveCount(0);
    await checkSheet(page);
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);

    // One more change: Overview's "Deploy 1 change" opens the sheet on the environment it counts against.
    const more = await e2eOwnerApi(`/api/projects/${project}/ops`, {
      summary: "Add a workflow",
      ops: [
        {
          opId: "p-wf",
          type: "add_workflow",
          workflow: {
            id: "wf-sheet",
            name: "Sheet check",
            nodes: [{ id: "node-trigger", type: "trigger.manual", label: "Manual Trigger", data: {} }],
            edges: [],
          },
        },
      ],
    });
    expect(more.status, JSON.stringify(more.body)).toBeLessThan(300);
    await page.goto(`/p/${project}/overview`);
    const next = page.getByTestId("overview-next-action");
    await expect(next).toHaveText(/^Deploy 1 change/, { timeout: 15_000 });
    await next.click();
    await expect(sheet).toHaveAttribute("data-env", "preview");
    await page.getByTestId("deploy-plan-cancel").click();

    // A viewer can't open it: not from the top bar, Overview, the Deploys cards, nor an open-deploy event.
    const { viewer, close } = await asViewer(browser, `/p/${project}/overview`);
    await expect(viewer.getByTestId("overview-next-action")).toHaveText(/^Deploy 1 change/, { timeout: 15_000 });
    await expect(viewer.getByTestId("overview-next-action")).toBeDisabled();
    await expect(viewer.getByTestId("deploy-button")).toBeDisabled();
    await viewer.evaluate((p) => window.dispatchEvent(new CustomEvent("studio:open-deploy", { detail: { project: p, envName: "preview" } })), project);
    await viewer.waitForTimeout(500);
    await expect(viewer.getByTestId("deploy-plan-sheet")).toHaveCount(0);
    await expect(viewer.getByTestId("deploy-plan-modal")).toHaveCount(0);
    await viewer.goto(`/p/${project}/deploys`);
    await expect(viewer.getByTestId("view-deploys")).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
    expect(await viewer.locator("[data-testid^=deploys-env-deploy-]").count()).toBe(0);
    await viewer.evaluate((p) => window.dispatchEvent(new CustomEvent("studio:open-deploy", { detail: { project: p, envName: "sandbox" } })), project);
    await viewer.waitForTimeout(500);
    await expect(viewer.getByTestId("deploy-plan-sheet")).toHaveCount(0);
    await expect(viewer.getByTestId("deploy-plan-modal")).toHaveCount(0);
    await expect(viewer.locator("body")).not.toContainText("4/4");
    await close();

    // A deploy left running by a closed sheet shows in the next one, which can't start a second (the deploy is held
    // until the sheet was opened again).
    let releaseDeploy: () => void = () => {};
    const deployHeld = new Promise<void>((resolve) => (releaseDeploy = resolve));
    let deploys = 0;
    await page.route(`**/api/projects/${project}/environments/preview/deploy**`, async (route) => {
      deploys += 1;
      await deployHeld;
      await route.continue();
    });
    await next.click();
    await expect(sheet).toHaveAttribute("data-env", "preview");
    await expect(page.getByTestId("deploy-plan-reason")).toHaveText(/^Deploys revision r\d+ to Preview\.$/, { timeout: 15_000 });
    await page.getByTestId("deploy-plan-deploy").click();
    await expect(sheet).toHaveAttribute("data-state", "deploying");
    await page.getByTestId("deploy-plan-cancel").click();
    await expect(sheet).toHaveCount(0);
    await page.getByTestId("deploy-button").click();
    await expect(sheet).toHaveAttribute("data-state", "deploying", { timeout: 15_000 });
    await expect(page.getByTestId("deploy-plan-progress")).toBeVisible();
    // Deploy is busy (a loading button drops its click): clicking it starts no second deploy.
    await expect(page.getByTestId("deploy-plan-deploy")).toHaveAttribute("aria-busy", "true");
    await page.getByTestId("deploy-plan-deploy").click();
    await expect(page.getByTestId("deploy-plan-reason")).toHaveText("The deploy is running");
    releaseDeploy();
    await expect(sheet).not.toHaveAttribute("data-state", "deploying", { timeout: 60_000 });
    expect(deploys).toBe(1);
    await page.unroute(`**/api/projects/${project}/environments/preview/deploy**`);
  });

  test("story 14.54: an answer that asks about the timed jobs is confirmed with the keyboard, and the deploy goes on", async ({ page }) => {
    test.setTimeout(240_000);
    await signIn(page, "alice@example.com", "password12345");
    await newProject(page);
    const project = await currentProject(page);
    const seeded = await e2eOwnerApi(`/api/projects/${project}/ops`, {
      summary: "Schedules",
      ops: ["multi-workspace", "cron-alarms"].map((brickId) => ({ opId: `j-${brickId}`, type: "enable_brick", brickId, config: {} })),
    });
    expect(seeded.status, JSON.stringify(seeded.body)).toBeLessThan(300);
    const orgs = (await e2eOwnerApi("/api/orgs", undefined, "GET")).body as { orgs?: Array<{ id: string; slug?: string }> };
    const acme = orgs.orgs?.find((o) => o.slug === "acme") ?? orgs.orgs?.[0];
    await holdAcmeCloudflareTokens();
    const saved = await e2eOwnerApi(`/api/orgs/${acme!.id}/cloudflare-tokens/verify-and-save`, {
      token: "cf_scoped_valid_token_e2e_story1454_7713",
      accountName: "E2E Story 14.54 Account",
      projectId: project,
    });
    expect(saved.status, JSON.stringify(saved.body)).toBeLessThan(300);

    // The refusal of an account that has the app's database already, with the jobs as this server words them; the rest is real.
    const { timedJobs } = (await e2eOwnerApi(`/api/projects/${project}/environments/preview/plan`, {})).body as {
      timedJobs: { jobs: Array<{ id: string; does: string }>; confirm: boolean };
    };
    expect(timedJobs.confirm).toBe(false);
    const sent: Array<{ confirmTimedJobs?: string[] }> = [];
    await page.route(`**/api/projects/${project}/environments/preview/deploy`, async (route) => {
      const body = route.request().postDataJSON() as { confirmTimedJobs?: string[] };
      sent.push(body);
      if (body.confirmTimedJobs) return route.continue();
      return route.fulfill({
        status: 422,
        json: { ok: false, error: { code: "TIMED_JOBS_CONFIRMATION_REQUIRED", message: "Not confirmed.", timedJobs: timedJobs.jobs } },
      });
    });

    await page.goto(`/p/${project}/deploys`);
    await page.getByTestId("deploy-button").click();
    const sheet = page.getByTestId("deploy-plan-sheet");
    await expect(sheet).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
    await expect(page.getByTestId("timed-jobs-confirm")).toHaveCount(0);
    await page.getByTestId("deploy-plan-deploy").click();

    const jobs = page.getByRole("group", { name: "This deploy starts timed jobs of the app" });
    await expect(jobs).toBeFocused({ timeout: 15_000 });
    await expect(jobs).toBeInViewport();
    for (const job of timedJobs.jobs) await expect(jobs).toContainText(job.does);
    await expect(page.getByTestId("deploy-plan-deploy")).toBeDisabled();
    await expect(page.getByTestId("deploy-plan-reason")).toHaveText("Read and confirm the timed jobs first");
    await checkSheet(page);

    // The tells check moves the focus around; back to where the answer had put it.
    await jobs.focus();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("checkbox", { name: "Start these timed jobs in Preview" })).toBeFocused();
    await page.keyboard.press("Space");
    await expect(page.getByTestId("deploy-plan-deploy")).toBeEnabled();
    await page.getByTestId("deploy-plan-deploy").press("Enter");
    await expect(sheet).toHaveAttribute("data-state", "deployed", { timeout: 60_000 });
    expect(sent.map((body) => body.confirmTimedJobs)).toEqual([undefined, timedJobs.jobs.map((job) => job.id)]);
  });
});
