// Story 11.1, live: on a deployed Studio, /p/<project>/deploys?env=production shows the three environment cards with
// their revisions and Production's deploy history from the deployments API, the sidebar marks Deploys current, Deploy on
// a card opens the legacy deploy plan, and a viewer of the project sees the lock and the reason with no Deploy or Roll
// back. Axe and the tells check run on the page. A Worker-hosted Studio has no bundler yet (story 11.2), so the deploys
// that make the history run on a Studio deployed with PX_DEPLOY_CLIENT=fake, as 8.14's did. Runs only when
// STUDIO_LIVE_URL is set:
//
//   STUDIO_LIVE_URL=<url> STUDIO_LIVE_DEPLOY_CLIENT=fake npx playwright test --project live --workers=1 apps/studio-web/e2e-live/deploys-tracer.live.spec.ts
//
// Set STUDIO_LIVE_RESULT to a file path to have the run's observations written there as JSON (the host is not in it).
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { newProject } from "../e2e/shell-helpers.ts";
import { measureTells } from "../e2e/tells.ts";
import { retryWhenUnreachable } from "./session-retry.ts";

const liveUrl = process.env.STUDIO_LIVE_URL;
const fakeDeployClient = process.env.STUDIO_LIVE_DEPLOY_CLIENT === "fake";

test.skip(!liveUrl, "STUDIO_LIVE_URL is not set");
test.use({ baseURL: liveUrl, extraHTTPHeaders: {} });

async function signUp(page: Page, name: string, email: string, query = "") {
  retryWhenUnreachable(page);
  await page.goto(`/${query}`);
  await expect(page.getByTestId("auth-screen")).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("auth-tab-signup").click();
  await page.getByTestId("auth-name-input").fill(name);
  await page.getByTestId("auth-email-input").fill(email);
  await page.getByTestId("auth-password-input").fill(`pw-${randomBytes(12).toString("hex")}`);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 30_000 });
}

async function pageChecks(page: Page): Promise<{ axeSerious: string[]; tells: number }> {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).include("[data-testid=view-deploys]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const axeSerious = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id);
  expect(axeSerious).toEqual([]);
  const tells = await measureTells(page, "[data-testid=view-deploys]");
  expect(tells).toEqual([]);
  return { axeSerious, tells: tells.length };
}

test("the deploys page on the deployed Studio: Production by URL, cards with revisions, history from the API, legacy plan, viewer lock", async ({
  page,
  browser,
}) => {
  test.skip(!fakeDeployClient, "needs a Studio deployed with PX_DEPLOY_CLIENT=fake (STUDIO_LIVE_DEPLOY_CLIENT=fake): a Worker-hosted Studio has no bundler");
  test.setTimeout(300_000);
  const suffix = randomBytes(4).toString("hex");
  const project = `deploys-tracer-${suffix}`;
  const origin = new URL(liveUrl!).origin;

  await signUp(page, "Owner", `deploys-owner-${suffix}@example.com`, `?newProject=${project}`);
  await newProject(page);
  await expect(page.getByTestId("project-switcher")).toHaveAttribute("data-project", project, { timeout: 30_000 });

  // A deployable app: core-auth (production refuses the stub identity) with its secret bound, a Cloudflare account
  // connected (the in-memory control plane takes a token by its spelling; no real token goes near this Studio).
  const post = async (path: string, data: unknown) => {
    const res = await page.request.post(path, { headers: { origin }, data });
    expect(res.status(), await res.text()).toBeLessThan(300);
    return (await res.json()) as Record<string, unknown>;
  };
  await post(`/api/projects/${project}/ops`, {
    summary: "A deployable app",
    ops: [
      { opId: "d-auth", type: "enable_brick", brickId: "core-auth", config: { authProfile: "paid" } },
      { opId: "d-identity", type: "set_identity", identity: "core-auth" },
    ],
  });
  await post(`/api/projects/${project}/secrets`, {
    ref: `sec_better_auth_secret_${project.replace(/-/g, "_")}`,
    kind: "brick_secret",
    label: "BETTER_AUTH_SECRET",
    appOrBrick: "core-auth",
    value: randomBytes(32).toString("base64url"),
    bindTarget: { targetKind: "brick", targetId: "core-auth", secretName: "BETTER_AUTH_SECRET" },
  });
  const orgs = ((await (await page.request.get("/api/orgs")).json()) as { orgs: Array<{ id: string }> }).orgs;
  const org = orgs[0]!.id;
  await post(`/api/orgs/${org}/cloudflare-tokens/verify-and-save`, {
    token: `cf_scoped_valid_token_deploys_${randomBytes(6).toString("hex")}`,
    accountName: "Deploys tracer account",
    projectId: project,
  });
  await post(`/api/projects/${project}/environments/preview/deploy`, {});
  const first = (await post(`/api/projects/${project}/environments/production/deploy`, {})) as { revision?: number };
  await post(`/api/projects/${project}/ops`, {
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
  // Production takes only what Preview runs (story 14.15).
  const preview = (await post(`/api/projects/${project}/environments/preview/deploy`, {})) as { revision?: number };
  const second = (await post(`/api/projects/${project}/environments/production/deploy`, {})) as { revision?: number };
  expect(second.revision).toBeGreaterThan(first.revision ?? 0);

  // Production by URL, answered by the host on a reload.
  await page.goto(`/p/${project}/deploys?env=production`);
  const opened = await page.reload();
  const openStatus = opened?.status() ?? null;
  expect(openStatus).toBe(200);
  await expect(page.getByTestId("view-deploys")).toHaveAttribute("data-state", "ready", { timeout: 30_000 });
  await expect(page.getByTestId("view-deploys")).toHaveAttribute("data-env", "production");
  await expect(page.getByTestId("deploys-env-card-production")).toHaveAttribute("data-selected", "true");
  await expect(page.getByTestId("deploys-env-revision-production")).toHaveText(`r${second.revision}`, { timeout: 30_000 });
  await expect(page.getByTestId("deploys-env-revision-preview")).toHaveText(`r${preview.revision}`);
  // The 24h health answer read from the deployed Worker: nothing has called the fresh deploys, so both say so in words
  // (not Checking, not Health unknown), and no environment's health failed to load.
  await expect(page.getByTestId("deploys-env-health-production")).toHaveText("No traffic yet", { timeout: 30_000 });
  await expect(page.getByTestId("deploys-env-health-preview")).toHaveText("No traffic yet", { timeout: 30_000 });
  await expect(page.getByTestId("deploys-partial")).toHaveCount(0);
  const cards = await page.locator("[data-slot=environment-card]").evaluateAll((els) =>
    els.map((el) => ({
      id: el.getAttribute("data-testid"),
      selected: el.getAttribute("data-selected"),
      revision: el.querySelector("[data-testid^=deploys-env-revision-]")?.textContent ?? null,
      health: el.querySelector("[data-slot=environment-health]")?.textContent ?? null,
      meta: el.querySelector("[data-slot=environment-meta]")?.textContent ?? null,
    })),
  );
  expect(cards.map((c) => c.id)).toEqual(["deploys-env-card-production", "deploys-env-card-preview", "deploys-env-card-sandbox"]);
  const rows = page.getByTestId("deploys-history").locator("[data-slot=table-row]");
  await expect(rows).toHaveCount(2, { timeout: 30_000 });
  await expect(rows.nth(0)).toContainText(`r${second.revision}`);
  await expect(rows.nth(0)).toContainText("Live");
  await expect(rows.nth(1)).toContainText(`r${first.revision}`);
  const historyRows = await rows.evaluateAll((els) => els.map((el) => Array.from(el.querySelectorAll("td")).map((td) => (td.textContent ?? "").trim())));
  const sidebarCurrent = await page.getByTestId("sidebar-item-deploys").getAttribute("aria-current");
  expect(sidebarCurrent).toBe("page");
  const ownerChecks = await pageChecks(page);

  // Deploy on the Production card opens the legacy deploy plan.
  await page.getByTestId("deploys-env-deploy-production").click();
  await expect(page.getByTestId("deploy-plan-modal")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("deploy-plan-env-tab-production")).toHaveClass(/bg-accent/);
  await page.getByTestId("close-deploy-plan-modal").click();
  await expect(page.getByTestId("deploy-plan-modal")).toHaveCount(0);

  // A viewer of the project: the lock and the reason, and no Deploy or Roll back.
  const viewerContext = await browser.newContext({ baseURL: liveUrl, extraHTTPHeaders: {}, viewport: { width: 1440, height: 900 } });
  const viewer = await viewerContext.newPage();
  const viewerEmail = `deploys-viewer-${suffix}@example.com`;
  await signUp(viewer, "Viewer", viewerEmail);
  const added = await page.evaluate(
    async ({ email, orgId }) => {
      const res = await fetch(`/api/orgs/${encodeURIComponent(orgId)}/members`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, role: "viewer" }),
      });
      // Story 11.16: a non-member is invited (202) and joins by accepting.
      const body = (await res.json()) as { invite?: { id: string } };
      return { status: res.status, inviteId: body.invite?.id ?? "" };
    },
    { email: viewerEmail, orgId: org },
  );
  expect(added.status).toBe(202);
  const accepted = await viewer.evaluate(
    async (inviteId) =>
      (
        await fetch(`/api/me/invites/${encodeURIComponent(inviteId)}/accept`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ expectedRole: "viewer" }),
        })
      ).status,
    added.inviteId,
  );
  expect(accepted).toBe(200);
  await viewer.goto(`/p/${project}/deploys?env=production`);
  await expect(viewer.getByTestId("view-deploys")).toHaveAttribute("data-state", "ready", { timeout: 30_000 });
  const lock = viewer.getByTestId("deploys-read-only");
  await expect(lock).toHaveText("Viewers can't deploy. Ask an owner, admin or builder.", { timeout: 30_000 });
  const lockText = (await lock.textContent())?.trim() ?? null;
  await expect(viewer.getByTestId("deploys-history").locator("[data-slot=table-row]")).toHaveCount(2, { timeout: 30_000 });
  const viewerActions = await viewer.locator("[data-testid^=deploys-env-deploy-], [data-testid^=deploys-env-rollback-]").count();
  expect(viewerActions).toBe(0);
  const viewerChecks = await pageChecks(viewer);
  await viewerContext.close();

  const resultPath = process.env.STUDIO_LIVE_RESULT;
  if (resultPath) {
    writeFileSync(
      resultPath,
      `${JSON.stringify(
        {
          project,
          deploys: { preview: preview.revision, production: [first.revision, second.revision], through: "fake deploy client (PX_DEPLOY_CLIENT=fake)" },
          productionUrl: { path: `/p/${project}/deploys?env=production`, reloadStatus: openStatus, cards },
          history: { env: "production", rows: historyRows },
          sidebar: { deploysAriaCurrent: sidebarCurrent },
          legacyPlan: { opened: true, environment: "production" },
          viewer: { memberAdded: added, lock: lockText, deployOrRollbackActions: viewerActions },
          axe: { scope: "view-deploys", seriousOrCritical: [...ownerChecks.axeSerious, ...viewerChecks.axeSerious] },
          tells: { scope: "view-deploys", findings: ownerChecks.tells + viewerChecks.tells, runs: 2 },
        },
        null,
        2,
      )}\n`,
    );
  }
});
