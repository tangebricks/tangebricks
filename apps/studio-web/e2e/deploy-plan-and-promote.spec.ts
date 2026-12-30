import { expect, studioTest } from "./studio-test.ts";
import { holdAcmeCloudflareTokens, releaseAcmeCloudflareTokens } from "./acme-cloudflare-tokens.ts";
import type { Page } from "@playwright/test";
import { MAJORS, stubMajorUpgradeStudio } from "./upgrade-ack-stubs.ts";
import { MARKUP_NOTES, MINOR, PATCH, stubUpgradeReview } from "./upgrade-review-stubs.ts";
import { closeMenu, openEnvironmentMenu } from "./shell-helpers.ts";
import { measureTells } from "./tells.ts";

const test = studioTest();

/** Story 11.4: the top bar's Deploy opens the deploy plan sheet, where the upgrades are acknowledged (the full plan is gone). */
async function openPlanSheet(page: Page) {
  await page.getByTestId("deploy-button").click();
  const sheet = page.getByTestId("deploy-plan-sheet");
  await expect(sheet).toBeVisible({ timeout: 15_000 });
  await expect(sheet).toHaveAttribute("data-env", "preview");
  return sheet;
}

test.describe("Story 5.3: Pre-deploy Plan & Diff Modal, Destructive-Migration Guard & Stub-Identity Blocker (Real Backend)", () => {
  // Acme's deploy tokens are shared: each test revokes what it saved (see acme-cloudflare-tokens.ts).
  test.afterEach(releaseAcmeCloudflareTokens);

  test("verifies first-time create plan, SQL preview, noop repeat plan, production stub-identity blocker + switch to core-auth, inline secret addition, destructive migration confirmation guard, computed styles, and F5 reload persistence", async ({
    page,
  }) => {
    const VALID_TOKEN = "cf_scoped_valid_token_e2e_story53_8899";

    const pageErrors: string[] = [];
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });

    await page.goto("/");

    // 1. Sign in as Alice (Owner) against real Better Auth + STUDIO_DB
    await page.getByTestId("auth-email-input").fill("alice@example.com");
    await page.getByTestId("auth-password-input").fill("password12345");
    await page.getByTestId("auth-submit-button").click();

    await expect(page.getByTestId("studio-shell")).toBeVisible();
    await expect(page.getByTestId("project-switcher")).toHaveAttribute("data-project", "acme-saas");

    // Start from a clean, deterministic BYOC state: no deploy token in Acme, and none saved by another spec meanwhile.
    await holdAcmeCloudflareTokens({ clean: true });

    // 2. Connect Cloudflare token on acme-saas via Guided Wizard
    await page.getByTestId("sidebar-item-connections").click();
    await expect(page.getByTestId("view-connections")).toBeVisible();

    const connectBtn = page.getByTestId("connect-cloudflare-button");
    const connectedAccount = page.getByTestId("cloudflare-connected-account-name");
    await expect(connectBtn.or(connectedAccount)).toBeVisible({ timeout: 10_000 });

    if (await connectBtn.isVisible()) {
      await connectBtn.click();
      // Story 11.11: the Connect Cloudflare sheet
      const sheet = page.getByRole("dialog", { name: "Connect Cloudflare" });
      await expect(sheet).toBeVisible();
      await sheet.getByTestId("cf-token-input").fill(VALID_TOKEN);
      await sheet.getByTestId("cf-verify-submit-button").click();
      await expect(sheet.getByTestId("cf-connected")).toBeVisible({ timeout: 10_000 });
      await sheet.getByTestId("cf-done-button").click();
    }
    await expect(connectedAccount).toBeVisible({ timeout: 10_000 });

    // 3. Open the deploy plan for preview from the Deploys page's Preview card (story 11.3: the deploy plan sheet; story
    // 11.10: Connections no longer holds the environment cards or the legacy plan's buttons)
    await page.getByTestId("sidebar-item-deploys").click();
    await expect(page.getByTestId("view-deploys")).toBeVisible();
    // The plan the sheet asks for, to check each queue, workflow and schedule it lists is shown (the legacy plan's
    // queue, cron and workflow cards).
    const firstPlanResponse = page.waitForResponse((res) => res.request().method() === "POST" && res.url().endsWith("/environments/preview/plan"));
    await page.getByTestId("deploys-env-deploy-preview").click();
    const firstPlan = (await (await firstPlanResponse).json()) as {
      queues: Array<{ queueName: string; action: string }>;
      workflows: Array<{ workflowName: string; action: string }>;
      cronTriggers: { currentCrons: string[]; nextCrons: string[] };
    };
    expect(Array.isArray(firstPlan.queues)).toBe(true);
    expect(Array.isArray(firstPlan.workflows)).toBe(true);
    expect(Array.isArray(firstPlan.cronTriggers?.nextCrons)).toBe(true);
    const sheet = page.getByTestId("deploy-plan-sheet");
    await expect(sheet).toHaveAttribute("data-env", "preview", { timeout: 15_000 });
    await expect(sheet).toHaveAttribute("data-state", "ready", { timeout: 15_000 });

    // Verify computed styles on the sheet: a fixed full-height panel, with no tells
    const sheetStyles = await page.locator("[data-slot=sheet]").evaluate((el) => {
      const cs = window.getComputedStyle(el);
      return { position: cs.position, display: cs.display };
    });
    expect(sheetStyles.position).toBe("fixed");
    expect(sheetStyles.display).not.toBe("none");
    expect(await measureTells(page, "[data-slot=sheet]")).toEqual([]);

    // First-time create plan: the counts and the resources it creates
    const counts = page.getByTestId("deploy-plan-counts");
    await expect(counts).toContainText("Will create");
    const planRegion = page.getByRole("region", { name: "The deploy plan" });
    await expect(planRegion).toContainText("App code");
    await expect(planRegion).toContainText("Database");
    // Queues, workflows and schedules: each one the plan creates is a row, under its kind
    for (const queue of firstPlan.queues.filter((q) => q.action === "create")) {
      await expect(planRegion).toContainText("Queue");
      await expect(planRegion).toContainText(queue.queueName);
    }
    for (const workflow of firstPlan.workflows.filter((w) => w.action === "create")) {
      await expect(planRegion).toContainText("Workflow");
      await expect(planRegion).toContainText(workflow.workflowName);
    }
    for (const cron of firstPlan.cronTriggers.nextCrons) {
      await expect(planRegion).toContainText("Schedule");
      await expect(planRegion).toContainText(cron);
    }

    // The SQL preview of a pending D1 migration, in a code well
    await expect(planRegion.getByLabel(/^SQL of /).first()).toContainText("CREATE TABLE");

    // 4. Deploy to preview -> verify the noop notice on the repeat plan
    const sheetDeploy = page.getByTestId("deploy-plan-deploy");
    await expect(sheetDeploy).toBeEnabled();
    await sheetDeploy.click();
    await expect(sheet).toHaveAttribute("data-state", "deployed", { timeout: 60_000 });
    await page.getByTestId("deploy-plan-cancel").click();
    await expect(sheet).toHaveCount(0);
    await page.getByTestId("deploys-env-deploy-preview").click();
    await expect(sheet).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
    await expect(page.getByTestId("deploy-plan-noop")).toContainText(/Preview already runs revision r\d+\. There's nothing new to deploy\./);
    await expect(sheetDeploy).toBeDisabled();
    await page.getByTestId("deploy-plan-cancel").click();
    await expect(sheet).toHaveCount(0);

    // 5. Production -> verify the PRODUCTION_IDENTITY_STUB_FORBIDDEN blocker
    await page.getByTestId("deploys-env-deploy-production").click();
    await expect(sheet).toHaveAttribute("data-env", "production", { timeout: 15_000 });
    await expect(sheet).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
    const stubBlocker = page.getByTestId("deploy-plan-check-stub-identity");
    await expect(stubBlocker).toBeVisible();
    await expect(stubBlocker).toContainText("Blocked");
    await expect(sheetDeploy).toBeDisabled();
    await expect(page.getByTestId("deploy-plan-reason")).toHaveText("Fix the checks marked Blocked or Missing to deploy");

    // Verify computed style on the blocked check: a status word with a visible colour, no tells in the sheet
    const blockerStyle = await stubBlocker.evaluate((el) => {
      const cs = window.getComputedStyle(el);
      return { display: cs.display, color: cs.color };
    });
    expect(blockerStyle.display).not.toBe("none");
    expect(blockerStyle.color).not.toBe("rgba(0, 0, 0, 0)");
    expect(await measureTells(page, "[data-slot=sheet]")).toEqual([]);

    // Story 14.43: "Switch to Better Auth" (core-auth) changes the draft. Production gets the build Preview runs, which still
    // has the stub, so it stays blocked and the check says what to do.
    await page.getByTestId("deploy-plan-switch-identity").click();
    await expect(stubBlocker).toContainText("Deploy Preview, then promote it.", { timeout: 15_000 });
    await expect(page.getByTestId("deploy-plan-draft-ahead")).toBeVisible();
    await expect(stubBlocker).toContainText("Blocked");
    await expect(sheetDeploy).toBeDisabled();
    await page.getByTestId("deploy-plan-cancel").click();
    await expect(sheet).toHaveCount(0);

    // 7. Register a pending destructive migration on preview and verify the Destructive Migration Guard: story 11.4, the
    // sheet's inline confirm (the full plan is gone).
    await page.evaluate(async () => {
      await fetch("/api/projects/acme-saas/environments/preview/plan", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          migrations: [
            {
              name: "9901_drop_legacy_sessions.sql",
              sql: "DROP TABLE IF EXISTS legacy_sessions; CREATE TABLE legacy_notes (id TEXT, body TEXT); ALTER TABLE legacy_notes DROP COLUMN body;",
            },
          ],
        }),
      });
    });

    await page.getByTestId("deploys-env-deploy-preview").click();
    await expect(sheet).toHaveAttribute("data-env", "preview", { timeout: 15_000 });
    await expect(sheet).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
    // Story 11.4: the destructive confirm is an inline step in the sheet (no dialog on a sheet)
    await expect(page.getByRole("alertdialog")).toHaveCount(0);

    const destructiveGuard = page.getByTestId("destructive-migration-guard");
    await expect(destructiveGuard).toBeVisible();
    await expect(destructiveGuard.locator('[data-kind="drop_table"]').first()).toBeVisible();
    await expect(destructiveGuard.locator('[data-kind="drop_column"]').first()).toBeVisible();
    await expect(destructiveGuard).toContainText("legacy_sessions");
    await expect(sheetDeploy).toBeDisabled();
    await expect(page.getByTestId("deploy-plan-reason")).toHaveText("Confirm the data that will be deleted first");

    // Check the confirmation -> Deploy enables
    const confirmCheckbox = page.getByTestId("destructive-migration-confirm-checkbox");
    await confirmCheckbox.click();
    await expect(confirmCheckbox).toHaveAttribute("aria-checked", "true");
    await expect(sheetDeploy).toBeEnabled();
    expect(await measureTells(page, "[data-slot=sheet]")).toEqual([]);
    const confirmedDeploy = page.waitForRequest((req) => req.method() === "POST" && req.url().endsWith("/environments/preview/deploy"));
    await sheetDeploy.click();
    const confirmedBody = (await confirmedDeploy).postDataJSON() as { confirmDestructive?: boolean; confirmedMigrationNames?: string[] };
    expect(confirmedBody.confirmDestructive).toBe(true);
    expect(confirmedBody.confirmedMigrationNames).toContain("9901_drop_legacy_sessions.sql");
    await expect(sheet).toHaveAttribute("data-state", "deployed", { timeout: 60_000 });
    await page.getByTestId("deploy-plan-cancel").click();
    await expect(sheet).toHaveCount(0);

    // 6. Preview now runs core-auth: Production is no longer blocked. The required secret is the one Studio generated for
    // Preview (story 1.19); the GitHub OAuth secrets are optional and get no input.
    await page.getByTestId("deploys-env-deploy-production").click();
    await expect(sheet).toHaveAttribute("data-env", "production", { timeout: 15_000 });
    await expect(sheet).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
    await expect(stubBlocker).toHaveCount(0);
    await expect(page.getByTestId("deploy-plan-check-secret-BETTER_AUTH_SECRET")).toContainText("is set");
    for (const secName of ["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"]) {
      await expect(page.getByTestId(`deploy-plan-secret-input-${secName}`)).toHaveCount(0);
      await expect(page.getByTestId(`deploy-plan-check-secret-${secName}`)).toContainText("Optional");
    }
    await page.getByTestId("deploy-plan-cancel").click();
    await expect(sheet).toHaveCount(0);

    // 8. Promote cached preview build to production -> verify the reused-build note & identical buildHash
    const promoteToProduction = async () => {
      const productionPlanResponse = page.waitForResponse((res) => res.request().method() === "POST" && res.url().endsWith("/environments/production/plan"));
      await page.getByTestId("deploys-env-deploy-production").click();
      // Story 11.4: Production's plan is of the build Preview runs (what the promote ships)
      const productionPlan = (await (await productionPlanResponse).json()) as {
        revision: number;
        promotedFromEnv?: string;
        worker: { nextBuildHash: string };
        d1: { destructiveWarnings: unknown[] };
      };
      expect(productionPlan.promotedFromEnv).toBe("preview");
      await expect(sheet).toHaveAttribute("data-env", "production", { timeout: 15_000 });
      await expect(sheet).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
      await expect(page.getByTestId("deploy-plan-reused-build")).toHaveText(
        `Promotes Preview's build ${productionPlan.worker.nextBuildHash.slice(0, 12)}. Nothing is rebuilt.`,
      );
      // Preview's build deletes no data in Production here: the 9901 migration was registered on Preview's plan, not
      // built into the build, and Production has no earlier schema. So no confirm is asked, and none is sent. (The
      // Production confirm itself is checked in deploy-plan-upgrades.spec, where Preview's build drops a table.)
      expect(productionPlan.d1.destructiveWarnings).toEqual([]);
      await expect(page.getByTestId("destructive-migration-guard")).toHaveCount(0);
      await expect(sheetDeploy).toBeEnabled();
      const promote = page.waitForRequest((req) => req.method() === "POST" && req.url().endsWith("/environments/production/promote"));
      await sheetDeploy.click();
      expect(((await promote).postDataJSON() as { confirmDestructive?: boolean }).confirmDestructive).toBeUndefined();
      await expect(sheet).toHaveAttribute("data-state", "deployed", { timeout: 60_000 });
      // The promote records the revision Preview's build was made from: the plan's (not the head's)
      await expect(page.getByTestId("deploy-plan-progress")).toContainText(
        `Production now runs revision r${productionPlan.revision}, promoted from Preview's build ${productionPlan.worker.nextBuildHash.slice(0, 12)}.`,
      );
      await page.getByTestId("deploy-plan-cancel").click();
      await expect(sheet).toHaveCount(0);
    };
    // The first promote: Production gets Preview's build for the first time
    await promoteToProduction();

    // 9. Commit a workflow-only edit and verify "Live without redeploy" hot-apply path on preview
    await page.evaluate(async () => {
      await fetch("/api/projects/acme-saas/ops", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          summary: "Update workflow node to hot-apply graph",
          ops: [
            {
              opId: `op_hot_wf_${Date.now()}`,
              type: "update_node",
              workflowId: "wf-billing",
              nodeId: "node-pick",
              data: { path: "amount_cents", hotApplied: true },
            },
          ],
        }),
      });
    });

    const hotPlanResponse = page.waitForResponse((res) => res.request().method() === "POST" && res.url().endsWith("/environments/preview/plan"));
    await page.getByTestId("deploys-env-deploy-preview").click();
    expect(((await (await hotPlanResponse).json()) as { action: string }).action).toBe("hot_apply_graphs");
    await expect(sheet).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
    await expect(page.getByTestId("deploy-plan-hot-apply")).toContainText("Live without redeploy");
    await sheetDeploy.click();
    await expect(sheet).toHaveAttribute("data-state", "deployed", { timeout: 60_000 });
    await expect(page.getByTestId("deploy-plan-progress")).toContainText("Live without redeploy");
    await page.getByTestId("deploy-plan-cancel").click();
    await expect(sheet).toHaveCount(0);

    // Re-promote updated build to production so both preview & production share the latest buildHash
    await promoteToProduction();

    // 10. Reload page (F5) and verify deployed environment state & identical buildHash persist in D1
    await page.reload();
    await expect(page.getByTestId("studio-shell")).toBeVisible();
    // Story 11.10: the environment badges left Connections; the Deploys page shows both revisions, and the
    // environments API (what the page reads) gives the build hashes.
    await page.getByTestId("sidebar-item-deploys").click();
    await expect(page.getByTestId("view-deploys")).toBeVisible();
    await expect(page.getByTestId("deploys-env-revision-preview")).toHaveText(/^r\d+$/);
    await expect(page.getByTestId("deploys-env-revision-production")).toHaveText(/^r\d+$/);

    const hashes = await page.evaluate(async () => {
      const res = await fetch("/api/projects/acme-saas/environments", { credentials: "include" });
      const body = (await res.json()) as { environments: Array<{ envName: string; buildHash?: string | null }> };
      return Object.fromEntries(body.environments.map((e) => [e.envName, e.buildHash ?? null]));
    });
    expect(hashes.preview).toBeTruthy();
    expect(hashes.preview).toBe(hashes.production);

    expect(pageErrors).toEqual([]);
  });

  // Story 6.2: a deploy moving two bricks across a major is refused (UPGRADE_MAJOR_REQUIRES_ACK) with each brick's move;
  // acknowledging one leaves the other refused; acknowledging both lets the plan and the deploy through, carrying them.
  test("Story 6.2: a major upgrade is refused until each brick is acknowledged, then the deploy carries the acknowledgements", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    const sent = await stubMajorUpgradeStudio(page);

    await page.goto("/");
    const authScreen = page.getByTestId("auth-screen");
    const shell = page.getByTestId("studio-shell");
    await expect(authScreen.or(shell)).toBeVisible({ timeout: 15_000 });
    if (await authScreen.isVisible()) {
      await page.getByTestId("auth-email-input").fill("alice@example.com");
      await page.getByTestId("auth-password-input").fill("password12345");
      await page.getByTestId("auth-submit-button").click();
    }
    await expect(shell).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("project-switcher")).toHaveAttribute("data-project", "acme-saas");
    await openEnvironmentMenu(page);
    await expect(page.getByTestId("env-menu-upgrades")).toContainText("Upgrade available (major)", { timeout: 15_000 });
    await closeMenu(page);

    const modal = await openPlanSheet(page);
    const panel = modal.getByTestId("deploy-plan-upgrade-ack");
    await expect(panel).toBeVisible();
    for (const m of MAJORS) await expect(panel).toContainText(`${m.brick}: ${m.from} → ${m.to} (major)`);
    await expect(modal.getByTestId("deploy-plan-counts")).toHaveCount(0);
    await expect(page.getByTestId("deploy-plan-deploy")).toBeDisabled();
    await expect(page.getByTestId("deploy-plan-reason")).toHaveText("Acknowledge the major upgrade first");
    // one brick acknowledged: the plan is asked again with it, and the other brick is still refused
    await modal.getByTestId(`deploy-plan-upgrade-ack-checkbox-${MAJORS[0].brick}`).check();
    await modal.getByTestId("deploy-plan-upgrade-ack-confirm").click();
    await expect.poll(() => sent.filter((r) => r.route === "plan").map((r) => r.body.acknowledgeUpgrades ?? null)).toContainEqual([MAJORS[0].acknowledge]);
    await expect(modal.getByTestId(`deploy-plan-upgrade-ack-row-${MAJORS[0].brick}`)).toHaveCount(0);
    await expect(modal.getByTestId(`deploy-plan-upgrade-ack-row-${MAJORS[1].brick}`)).toBeVisible();
    await expect(modal.getByTestId("deploy-plan-upgrade-ack-sent")).toContainText(MAJORS[0].acknowledge);
    // both acknowledged: the plan shows, then the deploy carries both acknowledgements
    await modal.getByTestId(`deploy-plan-upgrade-ack-checkbox-${MAJORS[1].brick}`).check();
    await modal.getByTestId("deploy-plan-upgrade-ack-confirm").click();
    await expect(modal.getByTestId("deploy-plan-counts")).toBeVisible();
    await expect(modal.getByTestId("deploy-plan-acknowledged-upgrades")).toContainText(MAJORS.map((m) => m.acknowledge).join(", "));
    await page.getByTestId("deploy-plan-deploy").click();
    await expect(modal).toHaveAttribute("data-state", "deployed");
    await expect(modal.getByTestId("deploy-plan-progress")).toContainText("Preview now runs revision r9");
    await expect
      .poll(() => sent.filter((r) => r.route === "deploy" && !r.refused).map((r) => r.body.acknowledgeUpgrades))
      .toEqual([MAJORS.map((m) => m.acknowledge)]);
    expect(sent.filter((r) => r.route === "deploy" && r.refused)).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  // Story 6.2: a plan answer that arrives after a newer request is dropped, and acknowledgements belong to one project:
  // switching the project closes the sheet, and the next one starts again with none. Story 11.4: the sheet's plan asked
  // with an acknowledgement is held; the sheet is closed and opened again (no acknowledgements); the held answer, late,
  // changes nothing there.
  test("Story 6.2: a late plan answer is ignored, and a project switch drops the acknowledgements", async ({ page }) => {
    let release: () => void = () => {};
    const sent = await stubMajorUpgradeStudio(page, { holdFirstPlan: new Promise<void>((resolve) => (release = resolve)), holdPlanAt: 2 });
    await signIn(page);
    let modal = await openPlanSheet(page);
    await expect(modal.getByTestId(`deploy-plan-upgrade-ack-row-${MAJORS[0].brick}`)).toBeVisible();
    await modal.getByTestId(`deploy-plan-upgrade-ack-checkbox-${MAJORS[0].brick}`).check();
    await modal.getByTestId("deploy-plan-upgrade-ack-confirm").click();
    // the plan asked with it (the second) is held
    await expect.poll(() => sent.filter((r) => r.route === "plan").length).toBe(2);
    await expect(modal.getByTestId("deploy-plan-upgrade-ack-sent")).toContainText(MAJORS[0].acknowledge);
    await expect(modal.getByTestId(`deploy-plan-upgrade-ack-row-${MAJORS[0].brick}`)).toHaveCount(0);
    await page.getByTestId("deploy-plan-cancel").click();
    await expect(modal).toHaveCount(0);
    modal = await openPlanSheet(page);
    for (const m of MAJORS) await expect(modal.getByTestId(`deploy-plan-upgrade-ack-row-${m.brick}`)).toBeVisible();
    // the held answer (a refusal naming only the other brick) now arrives, late: nothing changes
    release();
    await expect.poll(() => sent.filter((r) => r.route === "plan")[1]?.answered).toBe(true);
    for (const m of MAJORS) await expect(modal.getByTestId(`deploy-plan-upgrade-ack-row-${m.brick}`)).toBeVisible();
    await expect(modal.getByTestId("deploy-plan-upgrade-ack-sent")).toHaveCount(0);
    // acknowledged again here, then another project: the sheet closes; back on acme-saas, planned again without it
    await modal.getByTestId(`deploy-plan-upgrade-ack-checkbox-${MAJORS[0].brick}`).check();
    await modal.getByTestId("deploy-plan-upgrade-ack-confirm").click();
    await expect(modal.getByTestId("deploy-plan-upgrade-ack-sent")).toContainText(MAJORS[0].acknowledge);
    const switchProject = (name: string | null) =>
      page.evaluate((project) => {
        const store = (
          window as unknown as {
            __STUDIO_STORE__?: { getState: () => { projectState: Record<string, unknown> | null }; setState: (p: Record<string, unknown>) => void };
          }
        ).__STUDIO_STORE__;
        const state = store?.getState().projectState;
        if (!store || !state) throw new Error("no project state");
        store.setState({ projectState: { ...state, project: project ?? "acme-saas" } });
      }, name);
    await switchProject("acme-saas-elsewhere");
    await expect(modal).toHaveCount(0);
    await switchProject(null);
    const plansBefore = sent.filter((r) => r.route === "plan").length;
    modal = await openPlanSheet(page);
    await expect.poll(() => sent.filter((r) => r.route === "plan").length).toBeGreaterThan(plansBefore);
    await expect.poll(() => sent.filter((r) => r.route === "plan").at(-1)?.body.acknowledgeUpgrades ?? null).toBeNull();
    for (const m of MAJORS) await expect(modal.getByTestId(`deploy-plan-upgrade-ack-row-${m.brick}`)).toBeVisible();
    await expect(modal.getByTestId("deploy-plan-upgrade-ack-sent")).toHaveCount(0);
  });

  // Story 6.2: a refused deploy stays to be acknowledged, and only the acknowledgement's confirm sends it (the plain
  // Deploy stays disabled while a major is refused). Story 11.4: the sheet has no re-plan button (the unit test plans it
  // again under a refusal); the refused request is sent again exactly as it was, with the acknowledgements.
  test("Story 6.2: a deploy refusal survives a re-plan and blocks the plain deploy button", async ({ page }) => {
    const sent = await stubMajorUpgradeStudio(page, { planAccepts: true });
    await signIn(page);
    const modal = await openPlanSheet(page);
    await expect(modal.getByTestId("deploy-plan-counts")).toBeVisible();
    const deployButton = page.getByTestId("deploy-plan-deploy");
    await expect(page.getByTestId("deploy-plan-reason")).toHaveText(/^Deploys revision r9 to Preview\.$/);
    await deployButton.click();
    await expect(modal.getByTestId("deploy-plan-upgrade-ack")).toBeVisible();
    await expect(deployButton).toBeDisabled();
    await expect(modal.getByTestId("deploy-plan-progress")).toHaveCount(0);
    await expect(modal.getByTestId("deploy-plan-upgrade-ack-confirm")).toHaveText("Acknowledge and deploy to Preview");
    await deployButton.click({ force: true });
    for (const m of MAJORS) await modal.getByTestId(`deploy-plan-upgrade-ack-checkbox-${m.brick}`).check();
    await modal.getByTestId("deploy-plan-upgrade-ack-confirm").click();
    await expect(modal.getByTestId("deploy-plan-progress")).toContainText("Preview now runs revision r9");
    const first = sent.find((r) => r.route === "deploy")!.body;
    await expect
      .poll(() => sent.filter((r) => r.route === "deploy").map((r) => [r.body.acknowledgeUpgrades ?? null, r.refused]))
      .toEqual([
        [null, true],
        [MAJORS.map((m) => m.acknowledge), false],
      ]);
    // sent again as it was: the same build and revision
    expect(sent.filter((r) => r.route === "deploy")[1]!.body).toEqual({ ...first, acknowledgeUpgrades: MAJORS.map((m) => m.acknowledge) });
  });

  // Story 6.3: the upgrade review, from the environment chip's menu and in the deploy plan before preview: each brick's version
  // change and acknowledgement, its release notes (markup shown as text), the migrations it adds (a destructive one
  // flagged) and the settings that change or need a value; then the acknowledged deploy, as in story 6.2.
  test("Story 6.3: the upgrade review shows each brick's version change, notes, migrations and settings before preview", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    const sent = await stubMajorUpgradeStudio(page);
    await stubUpgradeReview(page);
    await signIn(page);

    // ---- from the environment chip's menu (the old top bar's badge): story 11.23, Deploys' Upgrades, whose Review opens
    // the deploy plan sheet at its Upgrades (story 11.4)
    await openEnvironmentMenu(page);
    const upgrades = page.getByTestId("env-menu-upgrades");
    await expect(upgrades).toContainText("Upgrade available (major)", { timeout: 15_000 });
    await upgrades.click();
    await page.getByTestId("deploys-upgrades-review-preview").click();
    const modal = page.getByTestId("deploy-plan-sheet");
    await expect(modal).toBeVisible();
    await expect(page.getByTestId("upgrade-review-dialog")).toHaveCount(0);
    await expect(modal).toHaveAttribute("data-env", "preview");
    const dialog = modal.getByTestId("deploy-plan-upgrade-review");
    await expect(dialog).toBeVisible();
    // opened at its Upgrades: the review has focus
    await expect.poll(() => dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    const p = "deploy-plan-upgrade-review";
    // a patch: version change and its notes, no migrations, no settings changes
    await expect(dialog.getByTestId(`${p}-version-${PATCH.id}`)).toHaveText(`${PATCH.id}: ${PATCH.from} → ${PATCH.to} (patch)`);
    await expect(dialog.getByTestId(`${p}-notes-${PATCH.id}-${PATCH.to}`)).toContainText(PATCH.notes);
    await expect(dialog.getByTestId(`${p}-migrations-${PATCH.id}`)).toContainText("No new migrations");
    await expect(dialog.getByTestId(`${p}-settings-${PATCH.id}`)).toContainText("No settings change");
    // a minor: no notes for its version, a migration by name, a destructive one flagged, a setting needing a value
    await expect(dialog.getByTestId(`${p}-notes-${MINOR.id}-${MINOR.to}`)).toHaveText(`No notes for ${MINOR.to}`);
    await expect(dialog.getByTestId(`${p}-migration-${MINOR.migration}`)).toHaveAttribute("data-destructive", "false");
    const destructive = dialog.getByTestId(`${p}-migration-${MINOR.destructive}`);
    await expect(destructive).toHaveAttribute("data-destructive", "true");
    await expect(destructive).toContainText("blocked until you confirm it");
    await expect(dialog.getByTestId(`${p}-setting-${MINOR.id}-${MINOR.setting}`)).toContainText("needs a value");
    // the majors: acknowledgement needed, and notes with markup shown as literal text (nothing of it runs)
    for (const m of MAJORS) {
      await expect(dialog.getByTestId(`${p}-version-${m.brick}`)).toHaveText(`${m.brick}: ${m.from} → ${m.to} (major)`);
      await expect(dialog.getByTestId(`${p}-ack-${m.brick}`)).toHaveText(`Needs acknowledgement (${m.acknowledge})`);
      await expect(dialog.getByTestId(`${p}-notes-${m.brick}-${m.to}`)).toContainText(MARKUP_NOTES);
    }
    await expect(dialog.locator("script, img")).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __upgradeReviewPwned?: boolean }).__upgradeReviewPwned ?? null)).toBeNull();
    // ---- in the same sheet: the review is expanded, with the 6.2 acknowledgement panel
    const toggle = modal.getByTestId("deploy-plan-review-upgrade-toggle");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    const review = modal.getByTestId("deploy-plan-upgrade-review");
    await expect(review.getByTestId(`deploy-plan-upgrade-review-version-${MINOR.id}`)).toHaveText(`${MINOR.id}: ${MINOR.from} → ${MINOR.to} (minor)`);
    await expect(modal.getByTestId("deploy-plan-upgrade-ack")).toBeVisible();
    // acknowledged in the panel: the review shows them as given, and the deploy carries both
    for (const m of MAJORS) await modal.getByTestId(`deploy-plan-upgrade-ack-checkbox-${m.brick}`).check();
    await modal.getByTestId("deploy-plan-upgrade-ack-confirm").click();
    await expect(modal.getByTestId("deploy-plan-counts")).toBeVisible();
    for (const m of MAJORS) await expect(review.getByTestId(`deploy-plan-upgrade-review-ack-${m.brick}`)).toHaveAttribute("data-acknowledged", "true");
    await page.getByTestId("deploy-plan-deploy").click();
    await expect(modal.getByTestId("deploy-plan-progress")).toContainText("Preview now runs revision r9");
    await expect
      .poll(() => sent.filter((r) => r.route === "deploy" && !r.refused).map((r) => r.body.acknowledgeUpgrades))
      .toEqual([MAJORS.map((m) => m.acknowledge)]);
    // the review can be folded away and back
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(modal.getByTestId("deploy-plan-upgrade-review")).toHaveCount(0);
    await toggle.click();
    await expect(modal.getByTestId("deploy-plan-upgrade-review")).toBeVisible();
    expect(pageErrors).toEqual([]);
  });
});

async function signIn(page: Page) {
  await page.goto("/");
  const authScreen = page.getByTestId("auth-screen");
  const shell = page.getByTestId("studio-shell");
  await expect(authScreen.or(shell)).toBeVisible({ timeout: 15_000 });
  if (await authScreen.isVisible()) {
    await page.getByTestId("auth-email-input").fill("alice@example.com");
    await page.getByTestId("auth-password-input").fill("password12345");
    await page.getByTestId("auth-submit-button").click();
  }
  await expect(shell).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("project-switcher")).toHaveAttribute("data-project", "acme-saas", { timeout: 15_000 });
}
