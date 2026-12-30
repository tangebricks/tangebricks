import { expect, studioTest } from "./studio-test.ts";
import { holdAcmeCloudflareTokens, releaseAcmeCloudflareTokens } from "./acme-cloudflare-tokens.ts";
import type { Page } from "@playwright/test";
import { closeMenu, currentProject, environmentLabel, newProject, openEnvironmentMenu, pickTemplate } from "./shell-helpers.ts";

const test = studioTest();

async function signInAsAlice(page: Page) {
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
}

test.describe("Story 9.3 — Zero-Credential Instant Sandbox Preview & One-Click Move to BYOC Promotion", () => {
  // Acme's deploy tokens are shared: each test revokes what it saved (see acme-cloudflare-tokens.ts).
  test.afterEach(releaseAcmeCloudflareTokens);

  test("AC 1, AC 2, AC 3, AC 4: zero-credential user creates ai-credits-saas project, deploys to Instant Sandbox Preview in < 120s, and promotes to BYOC preserving exact buildHash", async ({
    page,
  }) => {
    // Sign-in, the template and the sandbox deploy through the redesigned sheet (story 13.2) together pass the 60 s default.
    test.setTimeout(180_000);
    const t0 = Date.now();
    await signInAsAlice(page);

    // No deploy token in Acme, so Alice acts as a fresh zero-credential user (and none is saved meanwhile).
    await holdAcmeCloudflareTokens({ clean: true });

    // 1. Create a fresh empty project so no Cloudflare token is connected
    await newProject(page);
    await expect(page.getByTestId("overview-templates")).toBeVisible({
      timeout: 10_000,
    });

    const projectSlug = await currentProject(page);
    expect(projectSlug).toBeTruthy();

    // 2. Pick the AI credits SaaS starter template on the empty project's Overview (story 8.9); the Overview then shows
    // what's in the app
    await pickTemplate(page, "AI Credits SaaS");
    await expect(page.getByTestId("overview-contents")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r1");

    // 3. Click Top Bar Deploy button without a connected Cloudflare account: the sandbox deploy sheet (story 13.2), which
    // says no account is connected and offers Connect Cloudflare
    await page.getByTestId("deploy-button").click();
    const sandboxSheet = page.getByTestId("deploy-plan-sheet");
    await expect(sandboxSheet).toHaveAttribute("data-env", "sandbox");
    await expect(page.getByTestId("deploy-plan-no-account")).toContainText("No Cloudflare account is connected");
    await expect(page.getByTestId("deploy-plan-connect-cloudflare")).toHaveText("Connect Cloudflare");

    // 4. Deploy to the sandbox, then close the sheet
    await page.getByTestId("deploy-plan-deploy").click();
    await expect(sandboxSheet).toHaveAttribute("data-state", "deployed", { timeout: 60_000 });
    await page.getByTestId("deploy-plan-cancel").click();
    await expect(sandboxSheet).toHaveCount(0);

    // Story 7.7: the sandbox's status, where to try it and the promote action live in the environment chip's menu.
    const sandboxLine = page.getByTestId("env-menu-sandbox");
    const moveToByocBtn = page.getByTestId("move-to-byoc-button");

    await openEnvironmentMenu(page);
    await expect(sandboxLine).toContainText(/^Sandbox r1, expires in 7 days/, { timeout: 15_000 });
    // Story 13.7: the line says where to try the app, never the sandbox's address on the old product domain.
    await expect(sandboxLine).toContainText("Runs on Studio's account. Try it from Overview.");
    await expect(sandboxLine).not.toContainText("projectx");
    await expect(moveToByocBtn).toContainText("Move to my Cloudflare account");

    const timeToPreviewMs = Date.now() - t0;
    expect(timeToPreviewMs).toBeLessThan(120_000);

    const sandboxBuildHash = await sandboxLine.getAttribute("data-sandbox-build-hash");
    expect(sandboxBuildHash).toBeTruthy();
    await closeMenu(page);

    // 5. Insert a sample entity row into sample_usage_entries in the sandbox preview
    const insertStatus = await page.evaluate(async (slug) => {
      const res = await fetch(`/api/projects/${encodeURIComponent(slug)}/environments/preview/data/tables/sample_usage_entries/rows`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          workspaceId: "ws_e2e_promote",
          confirmWrite: true,
          row: {
            id: "row_e2e_1",
            metric: "llm_tokens",
            units: 750,
          },
        }),
      });
      return res.status;
    }, projectSlug);
    expect(insertStatus).toBe(201);

    // 6. Click "Move to my Cloudflare account" and promote to BYOC
    await openEnvironmentMenu(page);
    await moveToByocBtn.click();
    // Story 13.1: the promote sheet (the shared sheet) replaced the Move to BYOC modal and its banner.
    const promoteSheet = page.getByTestId("promote-sheet");
    await expect(promoteSheet).toBeVisible();
    await expect(promoteSheet).toHaveAttribute("data-state", "ready");

    // Story 17: sandbox rows are no longer copied on promote, so there is no copy option.
    await expect(page.getByTestId("promote-copy-sample-data-checkbox")).toHaveCount(0);

    await page.getByTestId("promote-token-input").fill("cf_ut_valid_e2e_promote_token_99887766");
    await page.getByTestId("promote-account-id-input").fill("abcdef0123456789abcdef0123456789");
    await page.getByTestId("promote-submit-button").click();

    // 7. The result stays in the sheet: promoted BYOC buildHash === sandboxBuildHash and the old sandbox removed
    await expect(promoteSheet).toHaveAttribute("data-state", "moved", { timeout: 15_000 });
    await expect(page.getByTestId("promote-token-input")).toHaveCount(0);

    const byocBuildHash = await page.getByTestId("promoted-byoc-build-hash").textContent();
    const promotedSandboxHash = await page.getByTestId("promoted-sandbox-build-hash").textContent();
    expect(byocBuildHash).toBe(sandboxBuildHash);
    expect(promotedSandboxHash).toBe(sandboxBuildHash);

    await expect(page.getByTestId("promoted-old-sandbox-destroyed")).toHaveText("Yes");
    await expect(page.getByTestId("promote-result")).toContainText("The sandbox was removed.");
    await expect(promoteSheet).not.toContainText(/sandboxBuildHash|assemble\(\)|BYOC|projectx\.dev/);
    await page.getByTestId("promote-done-button").click();
    await expect(promoteSheet).toHaveCount(0);
    await expect.poll(() => environmentLabel(page)).toMatch(/^Preview r\d+$/);
    await openEnvironmentMenu(page);
    await expect(sandboxLine).toContainText("No sandbox running");
    await closeMenu(page);

    // 8. Story 17: with the sandbox destroyed there is no data store Studio can reach (PREVIEW_NOT_DEPLOYED, story 11.25; no STUDIO_DB
    // fallback), and the sandbox status is promoted
    const verifyByocData = await page.evaluate(async (slug) => {
      const rowsRes = await fetch(
        `/api/projects/${encodeURIComponent(slug)}/environments/preview/data/tables/sample_usage_entries/rows?workspaceId=ws_e2e_promote`,
        {
          credentials: "include",
        },
      );
      const rowsBody = (await rowsRes.json()) as { error?: { code?: string } };
      const sbRes = await fetch(`/api/projects/${encodeURIComponent(slug)}/sandbox`, { credentials: "include" });
      const sbText = await sbRes.text();
      let sbBody: { sandbox: { status: string } | null } | null = null;
      try {
        sbBody = JSON.parse(sbText);
      } catch {
        // ignore
      }
      return {
        rowsStatus: rowsRes.status,
        rowsCode: rowsBody.error?.code ?? null,
        sandboxStatus: sbBody?.sandbox?.status ?? null,
      };
    }, projectSlug);

    expect(verifyByocData.rowsStatus).toBe(503);
    expect(verifyByocData.rowsCode).toBe("PREVIEW_NOT_DEPLOYED");
    expect(verifyByocData.sandboxStatus).toBe("promoted");
  });
});
