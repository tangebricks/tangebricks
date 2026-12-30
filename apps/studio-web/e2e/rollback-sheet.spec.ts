// Story 11.5's Verify: the rollback sheet on the Deploys page. A new project deployed to Preview twice (the fake deploy
// client of the e2e backend) rolls Preview back to the earlier deploy from the history table: the dry run shows before
// the confirm; "Restore data too" (the second deploy runs a migration, so the backend records a real restore point) keeps the confirm disabled
// until the environment's name is typed; a code-only rollback runs and the Preview card's revision changes. A viewer
// can't open the sheet. Axe and the tells check run with the sheet open.
import AxeBuilder from "@axe-core/playwright";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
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

/** Core-auth with its secret bound, so the project deploys. */
async function seedDeployable(project: string) {
  const seeded = await e2eOwnerApi(`/api/projects/${project}/ops`, {
    summary: "A deployable app",
    ops: [
      { opId: "r-auth", type: "enable_brick", brickId: "core-auth", config: { authProfile: "paid" } },
      { opId: "r-identity", type: "set_identity", identity: "core-auth" },
    ],
  });
  expect(seeded.status, JSON.stringify(seeded.body)).toBeLessThan(300);
  const secret = await e2eOwnerApi(`/api/projects/${project}/secrets`, {
    ref: `sec_better_auth_secret_${project.replace(/-/g, "_")}`,
    kind: "brick_secret",
    label: "BETTER_AUTH_SECRET",
    appOrBrick: "core-auth",
    value: "e2e-story-11-5-auth-secret-0123456789abcdef",
    bindTarget: { targetKind: "brick", targetId: "core-auth", secretName: "BETTER_AUTH_SECRET" },
  });
  expect(secret.status, JSON.stringify(secret.body)).toBeLessThan(300);
}

async function deployPreview(project: string, body: Record<string, unknown> = {}) {
  const res = await e2eOwnerApi(`/api/projects/${project}/environments/preview/deploy`, body);
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  return res.body as { deployId: string; revision: number };
}

test.describe("Rollback sheet (story 11.5)", () => {
  // Acme's deploy tokens are shared: each test revokes what it saved (see acme-cloudflare-tokens.ts).
  test.afterEach(releaseAcmeCloudflareTokens);

  test("rolls Preview back from the history table: dry run first, the data restore needs the name typed, a code-only rollback changes the card; a viewer can't open it", async ({
    page,
    browser,
  }) => {
    test.setTimeout(180_000);
    await signIn(page, "alice@example.com", "password12345");
    await newProject(page);
    const project = await currentProject(page);

    await seedDeployable(project);
    const orgs = (await e2eOwnerApi("/api/orgs", undefined, "GET")).body as { orgs?: Array<{ id: string; slug?: string }> };
    const acme = orgs.orgs?.find((o) => o.slug === "acme") ?? orgs.orgs?.[0];
    await holdAcmeCloudflareTokens();
    const saved = await e2eOwnerApi(`/api/orgs/${acme!.id}/cloudflare-tokens/verify-and-save`, {
      token: "cf_scoped_valid_token_e2e_story115_5511",
      accountName: "E2E Story 11.5 Account",
      projectId: project,
    });
    expect(saved.status, JSON.stringify(saved.body)).toBeLessThan(300);
    const first = await deployPreview(project);
    const more = await e2eOwnerApi(`/api/projects/${project}/ops`, {
      summary: "Add a workflow",
      ops: [
        {
          opId: "r-wf",
          type: "add_workflow",
          workflow: {
            id: "wf-credits",
            name: "Credit balance",
            nodes: [{ id: "node-trigger", type: "trigger.manual", label: "Manual Trigger", data: {} }],
            edges: [],
          },
        },
      ],
    });
    expect(more.status, JSON.stringify(more.body)).toBeLessThan(300);
    // A migration on the database the first deploy made: the backend saves a copy of the data before it runs (the
    // restore point "Restore data too" offers).
    const second = await deployPreview(project, {
      migrations: [{ name: "0002_create_invoices.sql", sql: "CREATE TABLE invoices (id TEXT PRIMARY KEY, amount REAL);" }],
    });
    expect(second.revision).toBeGreaterThan(first.revision);

    // Every rollback request the page sends, to check the dry run comes first and what the rollback asked for.
    const sent: Array<Record<string, unknown>> = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().includes(`/api/projects/${project}/environments/preview/rollback`)) {
        sent.push(JSON.parse(request.postData() ?? "{}") as Record<string, unknown>);
      }
    });

    await page.goto(`/p/${project}/deploys`);
    await expect(page.getByTestId("view-deploys")).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
    await expect(page.getByTestId("deploys-env-revision-preview")).toHaveText(`r${second.revision}`);

    // The earlier deploy's row: Roll back to this, from its ⋯ menu.
    const history = page.getByTestId("deploys-history");
    await history.getByRole("button", { name: `More actions for v1, r${first.revision}` }).click();
    await page.getByRole("menuitem", { name: "Roll back to this" }).click();

    // The dry run before the confirm: what's live and what it goes back to, then the plan cards.
    const sheet = page.getByRole("dialog", { name: "Roll back Preview" });
    await expect(sheet).toBeVisible();
    await expect(sheet.getByTestId("rollback-target-summary")).toContainText(`v1 · r${first.revision}`);
    await expect(sheet.getByTestId("rollback-worker-diff-card")).toContainText("Cached build reused", { timeout: 15_000 });
    await expect(sheet.getByTestId("rollback-workflows-diff-card")).toBeVisible();
    await expect.poll(() => sent.length).toBeGreaterThan(0);
    expect(sent[0]).toMatchObject({ targetDeploymentId: first.deployId, dryRun: true });
    expect(sent.filter((b) => b.dryRun !== true)).toEqual([]);
    const confirm = sheet.getByTestId("confirm-rollback-button");
    await expect(confirm).toBeEnabled();
    await checkSheet(page);

    // Restore data too: the confirm stays disabled until the environment's name is typed.
    const restore = sheet.getByRole("checkbox", { name: "Restore data too" });
    await expect(restore).toBeVisible();
    await restore.check();
    await expect(confirm).toBeDisabled();
    await expect(sheet.getByTestId("rollback-confirm-reason")).toHaveText("Type preview to confirm.");
    const typed = sheet.getByLabel("Type preview to confirm the data restore");
    await expect(typed).toBeFocused();
    await typed.fill("production");
    await expect(confirm).toBeDisabled();
    await expect(sheet.getByTestId("rollback-confirm-reason")).toHaveText("That doesn't match. Type preview exactly to confirm.");
    await typed.fill("preview");
    await expect(confirm).toBeEnabled();
    await checkSheet(page);

    // Back to code only, and roll back.
    await restore.uncheck();
    await expect(confirm).toBeEnabled();
    await expect(confirm).toContainText(`Roll back to v1 (r${first.revision})`);
    await confirm.click();
    await expect(sheet.getByTestId("rollback-success-banner")).toContainText(`Rolled back to r${first.revision}.`, { timeout: 30_000 });
    await expect(sheet.getByTestId("rollback-success-banner")).toContainText(`rolled back from ${second.deployId}`);
    await expect(sheet.getByTestId("rollback-success-data")).toHaveText("Code only: the data was kept.");
    expect(sent.filter((b) => b.dryRun !== true)).toEqual([
      { targetDeploymentId: first.deployId, orgId: expect.any(String), expectedCurrentDeploymentId: second.deployId },
    ]);
    await sheet.getByTestId("cancel-rollback-button").click();
    await expect(sheet).toHaveCount(0);

    // The Preview card's revision changed, and the history records the rollback.
    await expect(page.getByTestId("deploys-env-revision-preview")).toHaveText(`r${first.revision}`, { timeout: 15_000 });
    await expect(history).toContainText("Rollback");

    // A viewer of the project: no Roll back on the cards or the rows, so the sheet can't open.
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const viewer = await context.newPage();
    await signIn(viewer, "viewer@example.com", "viewerpass123");
    await viewer.goto(`/p/${project}/deploys`);
    await expect(viewer.getByTestId("view-deploys")).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
    await expect(viewer.getByTestId("deploys-history").locator("[data-slot=table-row]")).toHaveCount(3);
    expect(await viewer.locator("[data-testid^=deploys-env-rollback-]").count()).toBe(0);
    expect(
      await viewer
        .getByTestId("deploys-history")
        .getByRole("button", { name: /More actions/ })
        .count(),
    ).toBe(0);
    expect(await viewer.getByRole("button", { name: /Roll back/ }).count()).toBe(0);
    await expect(viewer.getByRole("dialog")).toHaveCount(0);
    await context.close();
  });
});
