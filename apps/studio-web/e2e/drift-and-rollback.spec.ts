import { expect, studioTest } from "./studio-test.ts";
import { MAJORS, ROLL_FORWARD_TARGET, stubMajorUpgradeStudio } from "./upgrade-ack-stubs.ts";
import { ROLLBACK_TARGET, SHOWN_LOSS_WINDOW, stubRollbackDataStudio } from "./rollback-data-stubs.ts";
import { closeMenu, environmentLabel, openEnvironmentMenu } from "./shell-helpers.ts";
import { holdAcmeCloudflareTokens, releaseAcmeCloudflareTokens } from "./acme-cloudflare-tokens.ts";

const test = studioTest();

test.describe("Epic 5 Story 5.5 — Environment Drift Detection & One-Click Rollback E2E", () => {
  // Acme's deploy tokens are shared: each test revokes what it saved (see acme-cloudflare-tokens.ts).
  test.afterEach(releaseAcmeCloudflareTokens);

  test("deploys v1 and v2, detects out-of-band Worker script hash drift, and rolls back to v1 creating v3 without rebuilding", async ({ page }) => {
    const VALID_TOKEN = "cf_scoped_valid_token_e2e_story55_8899";
    // The token this test saves is revoked when it ends, before another spec may expect none.
    await holdAcmeCloudflareTokens();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });

    await page.goto("/");

    // 1. Sign in as Alice (Owner) against real Better Auth + STUDIO_DB
    const emailInput = page.getByTestId("auth-email-input");
    // Story 7.8: a signed-out `/` goes to /sign-in first; wait for the sign-in form or the shell.
    await expect(emailInput.or(page.getByTestId("studio-shell"))).toBeVisible({ timeout: 15_000 });
    if (await emailInput.isVisible()) {
      await emailInput.fill("alice@example.com");
      await page.getByTestId("auth-password-input").fill("password12345");
      await page.getByTestId("auth-submit-button").click();
    }

    await expect(page.getByTestId("studio-shell")).toBeVisible();

    // 2. Create a dedicated project for Story 5.5 E2E and seed r1 via authenticated fetch
    const projectSlug = `e2e-s55-rb-${Date.now().toString(36).slice(-5)}`;
    const setupData = await page.evaluate(
      async ({ slug, token }) => {
        const orgsRes = await fetch("/api/orgs", { credentials: "include" });
        const orgsJson = (await orgsRes.json()) as {
          orgs?: Array<{ id: string }>;
        };
        const orgId = orgsJson.orgs?.[0]?.id ?? "org_default";

        await fetch(`/api/orgs/${orgId}/projects`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          credentials: "include",
          body: JSON.stringify({ project: slug }),
        });

        await fetch(`/api/projects/${slug}/ops`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-org-id": orgId,
          },
          credentials: "include",
          body: JSON.stringify({
            summary: "Seed r1 with core-auth, orders entity, and workflow v1",
            ops: [
              {
                opId: "op_e2e55_brick_ws",
                type: "enable_brick",
                brickId: "multi-workspace",
                config: {},
              },
              {
                opId: "op_e2e55_brick_auth",
                type: "enable_brick",
                brickId: "core-auth",
                // story 6.17: no email sender in this project, so core-auth runs its "paid" profile (passwords)
                config: { authProfile: "paid" },
              },
              {
                opId: "op_e2e55_brick_ent",
                type: "enable_brick",
                brickId: "dynamic-entities",
                config: {},
              },
              {
                opId: "op_e2e55_brick_wallet",
                type: "enable_brick",
                brickId: "credit-wallet",
                config: {},
              },
              {
                opId: "op_e2e55_brick_notif",
                type: "enable_brick",
                brickId: "in-app-notifications",
                config: {},
              },
              {
                opId: "op_e2e55_identity",
                type: "set_identity",
                identity: "core-auth",
              },
              {
                opId: "op_e2e55_orders",
                type: "add_entity",
                entity: {
                  name: "orders",
                  workspaceScoped: true,
                  fields: [{ name: "total", type: "text", required: true }],
                },
              },
              {
                opId: "op_e2e55_wf",
                type: "add_workflow",
                workflow: {
                  id: "wf_orders",
                  name: "Order Sync v1",
                  nodes: [
                    {
                      id: "n_sched",
                      type: "core.webhook",
                      label: "Order Webhook",
                      data: { method: "post" },
                    },
                    {
                      id: "n_debit",
                      type: "credit-wallet.debit",
                      label: "Debit Order Wallet",
                      data: { amount: 15 },
                    },
                  ],
                  edges: [
                    {
                      id: "e_1",
                      source: "n_sched",
                      target: "n_debit",
                      sourceHandle: "out",
                      targetHandle: "in",
                    },
                  ],
                },
              },
            ],
          }),
        });

        for (const secName of ["BETTER_AUTH_SECRET", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"]) {
          await fetch(`/api/projects/${slug}/secrets`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-org-id": orgId,
            },
            credentials: "include",
            body: JSON.stringify({
              ref: `sec_${secName.toLowerCase()}`,
              kind: "brick_secret",
              label: secName,
              appOrBrick: "core-auth",
              value: `super_secret_${secName.toLowerCase()}_value_12345`,
              bindTarget: {
                targetKind: "brick",
                targetId: "core-auth",
                secretName: secName,
              },
            }),
          });
        }

        await fetch(`/api/orgs/${orgId}/cloudflare-tokens/verify-and-save`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          credentials: "include",
          body: JSON.stringify({
            token,
            accountName: "E2E Story 5.5 Account",
            projectId: slug,
          }),
        });

        // Deploy v1
        const dep1Res = await fetch(`/api/projects/${slug}/environments/preview/deploy`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-org-id": orgId,
          },
          credentials: "include",
          body: JSON.stringify({}),
        });
        const dep1 = (await dep1Res.json()) as {
          deployId: string;
          revision: number;
          buildHash: string;
          assembleCount: number;
        };

        // Mutate workflow in next revision and deploy v2
        await fetch(`/api/projects/${slug}/ops`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-org-id": orgId,
          },
          credentials: "include",
          body: JSON.stringify({
            summary: "Update workflow debit node in v2",
            ops: [
              {
                opId: "op_e2e55_wf_v2",
                type: "update_node",
                workflowId: "wf_orders",
                nodeId: "n_debit",
                data: { amount: 25 },
              },
            ],
          }),
        });

        const dep2Res = await fetch(`/api/projects/${slug}/environments/preview/deploy`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-org-id": orgId,
          },
          credentials: "include",
          body: JSON.stringify({}),
        });
        const dep2 = (await dep2Res.json()) as {
          deployId: string;
          revision: number;
          buildHash: string;
          assembleCount: number;
        };

        return { orgId, dep1, dep2 };
      },
      { slug: projectSlug, token: VALID_TOKEN },
    );

    const { orgId, dep1, dep2 } = setupData;
    expect(dep2.buildHash).not.toBe(dep1.buildHash);

    // 3. Open Studio on the new project's Deploys page (story 11.10: the drift card and the deploy history left
    // Connections; drift shows in the environment chip's menu, the history and Roll back on Deploys)
    await page.goto(`/p/${projectSlug}/deploys?env=preview`);
    await expect(page.getByTestId("studio-shell")).toBeVisible();
    await expect(page.getByTestId("project-switcher")).toHaveAttribute("data-project", projectSlug);
    await expect(page.getByTestId("view-deploys")).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
    // The drift check (src/pages/deploys/drift-check.tsx) under the Preview card
    await expect(page.getByTestId("env-drift-status-preview")).toHaveText("In sync");
    await expect.poll(() => environmentLabel(page)).toBe(`Preview r${dep2.revision}`);
    // before the tamper, the environment chip's menu has nothing to report on drift
    await openEnvironmentMenu(page);
    await expect(page.getByTestId("env-menu-drift")).toContainText("No drift");
    await closeMenu(page);

    // 4. Simulate an out-of-band Worker script hash change on the mock control plane
    await page.evaluate(
      async ({ slug, oid }) => {
        await fetch(`/api/projects/${slug}/environments/preview/check-drift`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-org-id": oid,
          },
          credentials: "include",
          body: JSON.stringify({
            simulateOutOfBand: {
              workerHash: "oob_tampered_worker_hash_e2e",
            },
          }),
        });
      },
      { slug: projectSlug, oid: orgId },
    );

    // Check drift on the Preview card (story 11.10 moved it from Connections to Deploys)
    await page.getByTestId("check-drift-button-preview").click();

    // The drift line in the environment chip's menu (story 7.7 moved the top bar's badge there) and the out-of-band
    // drift details under the Preview card
    await expect(page.getByTestId("env-drift-status-preview")).toHaveText("Drift found");
    await openEnvironmentMenu(page);
    await expect(page.getByTestId("env-menu-drift")).toContainText("Drift found");
    await closeMenu(page);

    await expect(page.getByTestId("out-of-band-drift-item-preview-0")).toContainText("oob_tampered");

    // 5. Roll back on the Preview card: the deploy before the live one is v1
    const rollbackV1Btn = page.getByTestId("deploys-env-rollback-preview");
    await expect(rollbackV1Btn).toBeVisible();
    await rollbackV1Btn.click();

    // Story 11.5: the rollback sheet (a side panel, full height from the right), with the dry run before the confirm.
    const modal = page.getByRole("dialog", { name: "Roll back Preview" });
    await expect(modal).toBeVisible();
    // The dry run's layout: what is live now beside what the rollback goes back to (two columns, current → target).
    const diffSummary = modal.getByTestId("rollback-diff-summary");
    await expect(diffSummary).toBeVisible();
    const diffLayout = await diffSummary.evaluate((el) => {
      const s = window.getComputedStyle(el);
      return { display: s.display, columns: s.gridTemplateColumns.split(" ").filter(Boolean).length };
    });
    expect(diffLayout).toEqual({ display: "grid", columns: 2 });
    await expect(diffSummary.locator("dt")).toHaveText(["Live now", "Rolls back to"]);
    const [currentBox, targetBox] = await Promise.all([
      modal.getByTestId("rollback-current-summary").boundingBox(),
      modal.getByTestId("rollback-target-summary").boundingBox(),
    ]);
    expect(currentBox!.x).toBeLessThan(targetBox!.x);
    expect(Math.abs(currentBox!.y - targetBox!.y)).toBeLessThan(2);

    await expect(modal.getByTestId("rollback-target-summary")).toContainText(`v1 · r${dep1.revision} (${dep1.buildHash.slice(0, 10)})`);
    await expect(modal.getByTestId("rollback-worker-diff-card")).toContainText("Cached build reused");

    // 6. Confirm the rollback in the sheet
    await modal.getByTestId("confirm-rollback-button").click();
    await expect(modal.getByTestId("rollback-success-banner")).toContainText(`Rolled back to r${dep1.revision}`);
    // The new deployment is recorded as rolled back from the live one (v2)
    await expect(modal.getByTestId("rollback-success-banner")).toContainText(`rolled back from ${dep2.deployId}`);
    await modal.getByTestId("cancel-rollback-button").click();

    // 7. Verify v3 deployment is recorded with rollbackFromDeploymentId: v2, the environment chip returns to Preview · r<dep1.revision>, and v1 buildHash is active
    await expect.poll(() => environmentLabel(page)).toBe(`Preview r${dep1.revision}`);
    await expect(page.getByTestId("deploys-history")).toContainText("v3");
    await expect(page.getByTestId("deploys-history")).toContainText("Rollback");

    // 8. Reload (F5) and verify persistence of rolled-back deployment state and history
    await page.reload();
    await expect.poll(() => environmentLabel(page)).toBe(`Preview r${dep1.revision}`);
    await expect(page.getByTestId("deploys-history")).toContainText("v3");
    const active = await page.evaluate(async (slug) => {
      const res = await fetch(`/api/projects/${slug}/environments`, { credentials: "include" });
      const body = (await res.json()) as {
        environments: Array<{
          envName: string;
          buildHash?: string | null;
          deployments?: Array<{ versionLabel: string; rollbackFromDeploymentId: string | null }>;
        }>;
      };
      const preview = body.environments.find((e) => e.envName === "preview");
      return { buildHash: preview?.buildHash ?? null, latest: preview?.deployments?.[0] ?? null };
    }, projectSlug);
    expect(active.buildHash).toBe(dep1.buildHash);
    expect(active.latest).toMatchObject({ versionLabel: "v3", rollbackFromDeploymentId: dep2.deployId });

    expect(pageErrors).toEqual([]);
  });

  // Story 6.2: a rollback whose target runs bricks at a later major (a roll forward) gets the same acknowledgement UI as
  // a deploy: its review is refused with each brick's move, then reviewed and run again with the acknowledgements.
  test("Story 6.2: rolling forward across a major needs the same per-brick acknowledgement", async ({ page }) => {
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

    // Story 11.10: Roll back lives on the Deploys page; Preview's card rolls back to the deploy before the live one.
    await page.goto("/p/acme-saas/deploys?env=preview");
    const rollbackButton = page.getByTestId("deploys-env-rollback-preview");
    await expect(rollbackButton).toBeVisible({ timeout: 15_000 });
    await rollbackButton.click();

    const modal = page.getByRole("dialog", { name: "Roll back Preview" });
    const panel = modal.getByTestId("rollback-upgrade-ack");
    await expect(panel).toBeVisible();
    for (const m of MAJORS) await expect(panel).toContainText(`${m.brick}: ${m.from} → ${m.to} (major)`);
    await expect(modal.getByTestId("confirm-rollback-button")).toBeDisabled();

    for (const m of MAJORS) await modal.getByTestId(`rollback-upgrade-ack-checkbox-${m.brick}`).check();
    await modal.getByTestId("rollback-upgrade-ack-confirm").click();
    await expect(modal.getByTestId("rollback-acknowledged-upgrades")).toContainText(MAJORS.map((m) => m.acknowledge).join(", "));
    await expect(modal.getByTestId("confirm-rollback-button")).toBeEnabled();
    await modal.getByTestId("confirm-rollback-button").click();
    await expect(modal.getByTestId("rollback-success-banner")).toContainText("Rolled back to r6");

    const acks = MAJORS.map((m) => m.acknowledge);
    // the review without acknowledgements was refused, the one with them passed, and the one rollback run carried them
    await expect
      .poll(() => sent.filter((r) => r.route === "rollback" && r.body.dryRun !== true).map((r) => [r.body.acknowledgeUpgrades ?? null, r.refused]))
      .toEqual([[acks, false]]);
    const reviews = sent.filter((r) => r.route === "rollback" && r.body.dryRun === true);
    expect(reviews.some((r) => r.refused && r.body.acknowledgeUpgrades === undefined)).toBe(true);
    expect(reviews.some((r) => !r.refused && JSON.stringify(r.body.acknowledgeUpgrades) === JSON.stringify(acks))).toBe(true);
    // the Preview card's Roll back targeted the deploy before the live one
    expect(sent.filter((r) => r.route === "rollback").every((r) => r.body.targetDeploymentId === ROLL_FORWARD_TARGET)).toBe(true);
    expect(pageErrors).toEqual([]);
  });
  // Story 6.4: the rollback restores the code by default (the data is kept, the newer additive migration noted); the data
  // restore is opt-in: a separate checkbox shows its loss window, and the environment's name must be typed.
  test("Story 6.4: code rollback by default keeps the data; the opt-in data restore shows its loss window and needs the typed confirmation", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    const sent = await stubRollbackDataStudio(page);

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
    // Story 11.10: Roll back lives on the Deploys page; Preview's card rolls back to the deploy before the live one.
    await page.goto("/p/acme-saas/deploys?env=preview");

    // code only (the default): the plan says the data is kept, and the rollback sends no restore
    const rollbackButton = page.getByTestId("deploys-env-rollback-preview");
    await expect(rollbackButton).toBeVisible({ timeout: 15_000 });
    await rollbackButton.click();
    let modal = page.getByRole("dialog", { name: "Roll back Preview" });
    await expect(modal.getByTestId("rollback-code-only-card")).toContainText("the data is kept");
    await expect(modal.getByTestId("rollback-schema-note")).toContainText("older code runs on the current schema");
    await expect(modal.getByTestId("rollback-data-loss-window")).toContainText(SHOWN_LOSS_WINDOW);
    await expect(modal.getByRole("checkbox", { name: "Restore data too" })).not.toBeChecked();
    await expect(modal.getByTestId("confirm-rollback-button")).toBeEnabled();
    await modal.getByTestId("confirm-rollback-button").click();
    await expect(modal.getByTestId("rollback-success-banner")).toContainText("Rolled back to r6");
    await expect(modal.getByTestId("rollback-success-data")).toHaveText("Code only: the data was kept.");
    await expect
      .poll(() => sent.filter((b) => b.dryRun !== true))
      .toEqual([{ targetDeploymentId: ROLLBACK_TARGET, orgId: expect.any(String), expectedCurrentDeploymentId: "dep_e2e_6_2_r8" }]);
    await modal.getByTestId("cancel-rollback-button").click();

    // the opt-in data restore: checkbox, then the environment's name typed; anything else keeps the button disabled
    await rollbackButton.click();
    modal = page.getByRole("dialog", { name: "Roll back Preview" });
    await expect(modal.getByTestId("rollback-data-loss-window")).toContainText(SHOWN_LOSS_WINDOW);
    await modal.getByRole("checkbox", { name: "Restore data too" }).check();
    const confirm = modal.getByTestId("confirm-rollback-button");
    await expect(confirm).toBeDisabled();
    await expect(confirm).toContainText("restore data");
    const typed = modal.getByLabel("Type preview to confirm the data restore");
    await typed.fill("production");
    await expect(confirm).toBeDisabled();
    await typed.fill("preview");
    await expect(confirm).toBeEnabled();
    await confirm.click();
    await expect(modal.getByTestId("rollback-success-data")).toHaveText("The data was restored to the snapshot.");
    await expect
      .poll(() => sent.filter((b) => b.dryRun !== true && b.restoreData === true))
      .toEqual([
        {
          targetDeploymentId: ROLLBACK_TARGET,
          restoreData: true,
          confirmDataLoss: "preview",
          orgId: expect.any(String),
          expectedCurrentDeploymentId: "dep_e2e_6_2_r8",
        },
      ]);
    expect(pageErrors).toEqual([]);
  });
});
