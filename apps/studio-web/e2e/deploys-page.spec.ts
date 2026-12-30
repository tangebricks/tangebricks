// Story 11.1's tracer: the Deploys page on the new shell. A new project deployed to Preview and Production (the fake
// deploy client of the e2e backend) opens at /p/$project/deploys?env=production on the three environment cards with
// their revisions and Production's deploy history from the deployments API; the sidebar marks Deploys current; Deploy
// on a card opens the deploy plan sheet on that environment (story 11.3); choosing a card puts it in the URL; a viewer sees the lock
// and the reason with no Deploy or Roll back. Axe and the tells check run on the page.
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

async function checkPage(page: Page) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).include("[data-testid=view-deploys]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const serious = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(
    serious.map((v) => v.id),
    JSON.stringify(serious.map((v) => v.nodes.map((n) => [n.target, n.failureSummary]))),
  ).toEqual([]);
  expect(await measureTells(page, "[data-testid=view-deploys]")).toEqual([]);
}

/** Core-auth (production refuses the stub identity) with its secret bound, so both environments deploy. */
async function seedDeployable(project: string) {
  const seeded = await e2eOwnerApi(`/api/projects/${project}/ops`, {
    summary: "A deployable app",
    ops: [
      { opId: "d-auth", type: "enable_brick", brickId: "core-auth", config: { authProfile: "paid" } },
      { opId: "d-identity", type: "set_identity", identity: "core-auth" },
    ],
  });
  expect(seeded.status, JSON.stringify(seeded.body)).toBeLessThan(300);
  const secret = await e2eOwnerApi(`/api/projects/${project}/secrets`, {
    ref: `sec_better_auth_secret_${project.replace(/-/g, "_")}`,
    kind: "brick_secret",
    label: "BETTER_AUTH_SECRET",
    appOrBrick: "core-auth",
    value: "e2e-story-11-1-auth-secret-0123456789abcdef",
    bindTarget: { targetKind: "brick", targetId: "core-auth", secretName: "BETTER_AUTH_SECRET" },
  });
  expect(secret.status, JSON.stringify(secret.body)).toBeLessThan(300);
}

async function deploy(project: string, env: "preview" | "production") {
  const res = await e2eOwnerApi(`/api/projects/${project}/environments/${env}/deploy`, {});
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  return res.body as { deployId?: string; revision?: number };
}

async function asViewer(browser: Browser, path: string) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const viewer = await context.newPage();
  await signIn(viewer, "viewer@example.com", "viewerpass123");
  await viewer.goto(path);
  return { viewer, close: () => context.close() };
}

test.describe("Deploys page (story 11.1)", () => {
  // Acme's deploy tokens are shared: each test revokes what it saved (see acme-cloudflare-tokens.ts).
  test.afterEach(releaseAcmeCloudflareTokens);

  test("opens Production by URL with the three cards, its deploy history, Deploy through the plan sheet, and a viewer's lock", async ({ page, browser }) => {
    test.setTimeout(180_000);
    await signIn(page, "alice@example.com", "password12345");
    await newProject(page);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r0");
    const project = await currentProject(page);

    // Before anything is deployed: the cards say so and the history teaches what an environment is.
    await page.goto(`/p/${project}/deploys`);
    await expect(page.getByTestId("view-deploys")).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
    await expect(page.getByTestId("deploys-env-health-production")).toHaveText("Not deployed");
    await expect(page.getByTestId("deploys-history")).toContainText("Nothing has been deployed to Preview yet.");
    await expect(page.getByTestId("sidebar-item-deploys")).toHaveAttribute("aria-current", "page");
    await checkPage(page);

    // Two revisions, each on Preview and then on Production (Production takes only what Preview runs), then one more edit.
    await seedDeployable(project);
    const orgs = (await e2eOwnerApi("/api/orgs", undefined, "GET")).body as { orgs?: Array<{ id: string; slug?: string }> };
    const acme = orgs.orgs?.find((o) => o.slug === "acme") ?? orgs.orgs?.[0];
    await holdAcmeCloudflareTokens();
    const saved = await e2eOwnerApi(`/api/orgs/${acme!.id}/cloudflare-tokens/verify-and-save`, {
      token: "cf_scoped_valid_token_e2e_story111_4411",
      accountName: "E2E Story 11.1 Account",
      projectId: project,
    });
    expect(saved.status, JSON.stringify(saved.body)).toBeLessThan(300);
    await deploy(project, "preview");
    const first = await deploy(project, "production");
    const more = await e2eOwnerApi(`/api/projects/${project}/ops`, {
      summary: "Add a workflow",
      ops: [
        {
          opId: "d-wf",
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
    const preview = await deploy(project, "preview");
    const second = await deploy(project, "production");
    expect(second.revision).toBeGreaterThan(first.revision ?? 0);
    const later = await e2eOwnerApi(`/api/projects/${project}/ops`, {
      summary: "Rename the app",
      ops: [{ opId: "d-name", type: "set_metadata", metadata: { displayName: "Not live yet" } }],
    });
    expect(later.status, JSON.stringify(later.body)).toBeLessThan(300);

    // Production by URL: three cards with their revisions, and Production's history from the API, newest first.
    await page.goto(`/p/${project}/deploys?env=production`);
    await expect(page.getByTestId("view-deploys")).toHaveAttribute("data-env", "production", { timeout: 15_000 });
    await expect(page.getByTestId("deploys-env-card-production")).toHaveAttribute("data-selected", "true");
    await expect(page.getByTestId("deploys-env-revision-production")).toHaveText(`r${second.revision}`);
    await expect(page.getByTestId("deploys-env-revision-preview")).toHaveText(`r${preview.revision}`);
    await expect(page.getByTestId("deploys-env-revision-sandbox")).toHaveText("None");
    await expect(page.getByTestId("deploys-env-card-preview")).toContainText("1 change not live");
    const history = page.getByTestId("deploys-history");
    await expect(history).toHaveAttribute("data-env", "production");
    const rows = history.locator("[data-slot=table-row]");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText("v2");
    await expect(rows.nth(0)).toContainText(`r${second.revision}`);
    await expect(rows.nth(0)).toContainText("Live");
    await expect(rows.nth(1)).toContainText(`r${first.revision}`);
    await expect(page.getByTestId("sidebar-item-deploys")).toHaveAttribute("aria-current", "page");
    await checkPage(page);

    // Choosing a card puts its environment in the URL, Preview by omission.
    await page.getByTestId("deploys-env-card-preview").getByRole("button", { name: "Preview", exact: true }).click();
    await expect.poll(() => new URL(page.url()).search).toBe("");
    await expect(history).toHaveAttribute("data-env", "preview");
    await expect(rows).toHaveCount(2);
    await page.getByTestId("deploys-env-card-production").getByRole("button", { name: "Production", exact: true }).click();
    await expect.poll(() => new URL(page.url()).searchParams.get("env")).toBe("production");

    // Deploy on the Production card opens the deploy plan sheet on Production (story 11.3).
    await page.getByTestId("deploys-env-deploy-production").click();
    const plan = page.getByTestId("deploy-plan-sheet");
    await expect(plan).toHaveAttribute("data-env", "production");
    await page.getByTestId("deploy-plan-cancel").click();
    await expect(plan).toHaveCount(0);

    // Production's health doesn't load: the cards and the history stay, its card says Health unknown, and a callout
    // names it.
    await page.route(`**/api/projects/${project}/environments/production/health**`, (route) =>
      route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "NOT_CONFIGURED", message: "e2e" } }) }),
    );
    await page.reload();
    await expect(page.getByTestId("deploys-partial")).toContainText("Production's health didn't load.", { timeout: 15_000 });
    await expect(page.getByTestId("deploys-env-health-production")).toHaveText("Health unknown");
    await expect(page.getByTestId("deploys-env-revision-production")).toHaveText(`r${second.revision}`);
    await expect(rows).toHaveCount(2);
    await checkPage(page);
    await page.unroute(`**/api/projects/${project}/environments/production/health**`);

    // A viewer of the project: the lock and the reason, the cards and the history, no Deploy or Roll back.
    const { viewer, close } = await asViewer(browser, `/p/${project}/deploys?env=production`);
    await expect(viewer.getByTestId("view-deploys")).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
    await expect(viewer.getByTestId("deploys-read-only")).toHaveText("Viewers can't deploy. Ask an owner, admin or builder.");
    await expect(viewer.getByTestId("deploys-env-revision-production")).toHaveText(`r${second.revision}`);
    await expect(viewer.getByTestId("deploys-history").locator("[data-slot=table-row]")).toHaveCount(2);
    expect(await viewer.locator("[data-testid^=deploys-env-deploy-], [data-testid^=deploys-env-rollback-]").count()).toBe(0);
    expect(await viewer.getByRole("button", { name: /Roll back|Deploy to/ }).count()).toBe(0);
    await checkPage(viewer);
    await close();
  });

  test("corrects an unknown ?env= to Preview, by omission", async ({ page }) => {
    await signIn(page, "alice@example.com", "password12345");
    await newProject(page);
    const project = await currentProject(page);
    await page.goto(`/p/${project}/deploys?env=staging`);
    await expect(page.getByTestId("view-deploys")).toHaveAttribute("data-env", "preview", { timeout: 15_000 });
    await expect.poll(() => new URL(page.url()).searchParams.has("env")).toBe(false);
    await expect(page.getByTestId("deploys-env-card-preview")).toHaveAttribute("data-selected", "true");
    await expect(page.getByTestId("deploys-history")).toHaveAttribute("data-env", "preview");
  });
});
