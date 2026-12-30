// Story 11.4: the rest of the old full plan, in the deploy plan sheet. A Studio whose next deploy moves two bricks across
// a major and runs a migration that deletes data (acme-saas's environment routes are answered here, as the 6.2 stubs do;
// the server's own refusals are covered in studio-api's deploy-plan test and the upgrades node test). The sheet opens,
// can't deploy until both majors are acknowledged and the deleted data confirmed inline, deploys, promotes Preview's
// cached build to Production, and downloads the OpenAPI file. The legacy full plan and the review dialog are gone; axe
// and the tells check pass with the sheet open.
import AxeBuilder from "@axe-core/playwright";
import { expect, studioTest } from "./studio-test.ts";
import type { Page, Route } from "@playwright/test";
import { MAJORS } from "./upgrade-ack-stubs.ts";
import { measureTells } from "./tells.ts";

const test = studioTest();

const PROJECT = "acme-saas";
const hash = (c: string) => c.repeat(64);
const ACKS = MAJORS.map((m) => m.acknowledge);
const MIGRATION = "9902_drop_legacy_notes.sql";
const WARNINGS = [
  {
    migrationName: MIGRATION,
    statement: "DROP TABLE legacy_notes",
    kind: "drop_table",
    affectedTable: "legacy_notes",
    message: "Drops the table legacy_notes and every row in it.",
  },
];

interface Sent {
  route: "plan" | "deploy" | "promote";
  envName: string;
  body: Record<string, unknown>;
  status: number;
}

const refusal = (acks: readonly string[]) => {
  const open = MAJORS.filter((m) => !acks.includes(m.acknowledge));
  if (open.length === 0) return null;
  return {
    ok: false,
    error: {
      code: "UPGRADE_MAJOR_REQUIRES_ACK",
      message: "A major upgrade needs acknowledgement. Nothing was deployed.",
      refusals: open.map((m) => ({ code: "UPGRADE_MAJOR_REQUIRES_ACK", brick: m.brick, from: m.from, to: m.to, acknowledge: m.acknowledge, message: "m" })),
      requiresAcknowledgement: open.map((m) => m.acknowledge),
    },
  };
};

function plan(envName: "preview" | "production") {
  return {
    project: PROJECT,
    envName,
    revision: 9,
    deployedRev: envName === "preview" ? 8 : 7,
    action: "update",
    reusedCachedBuild: envName === "production",
    ...(envName === "production" ? { promotedFromEnv: "preview" } : {}),
    worker: { scriptName: `px-${PROJECT}-${envName}`, currentBuildHash: hash("a"), nextBuildHash: hash("b"), changed: true },
    d1: {
      databaseName: `px-${PROJECT}-${envName}-db`,
      createDatabase: false,
      pendingMigrations: [MIGRATION],
      pendingMigrationSql: { [MIGRATION]: "DROP TABLE legacy_notes;" },
      destructiveWarnings: WARNINGS,
    },
    queues: [],
    cronTriggers: { currentCrons: [], nextCrons: [], schedulesCount: 0, changed: false },
    workflows: [],
    secrets: [],
    blockers: [],
  };
}

const review = {
  bricks: MAJORS.map((m) => ({
    id: m.brick,
    from: m.from,
    to: m.to,
    kind: "major",
    acknowledgement: { key: m.acknowledge, acknowledged: false },
    changelog: [{ version: m.to, notes: `Breaking: ${m.brick} renames its settings.` }],
    migrations: [],
    settings: [],
    settingErrors: [],
  })),
};

function environment(envName: "preview" | "production", rev: number) {
  return {
    projectId: PROJECT,
    orgId: "org_e2e",
    envName,
    target: { type: "byoc", accountId: "0".repeat(32), tokenRef: "cft_e2e_11_4", envName },
    accountName: "E2E account",
    deployedRev: rev,
    buildHash: hash("a"),
    codeHash: hash("a"),
    graphHash: hash("a"),
    status: "deployed",
    updatedAt: "2026-12-09T10:00:00.000Z",
    deployments: [],
  };
}

/** Answers acme-saas's environment routes; refuses a deploy or promote the way the server does. */
async function stubStudio(page: Page): Promise<Sent[]> {
  const sent: Sent[] = [];
  await page.route(/\/api\/projects\/acme-saas\/environments(\?.*)?$/, (route) =>
    route.request().method() === "GET"
      ? route.fulfill({
          json: {
            project: PROJECT,
            orgId: "org_e2e",
            activeToken: {
              tokenRef: "cft_e2e_11_4",
              orgId: "org_e2e",
              accountId: "0".repeat(32),
              accountName: "E2E account",
              tokenLast4: "1144",
              scopes: [],
              status: "active",
              createdAt: "2026-12-01T00:00:00.000Z",
              lastVerifiedAt: "2026-12-09T00:00:00.000Z",
            },
            environments: [environment("preview", 8), environment("production", 7)],
            sandbox: null,
          },
        })
      : route.continue(),
  );
  await page.route(/\/api\/projects\/acme-saas\/environments\/(preview|production)\/upgrades(\?.*)?$/, (route) =>
    route.fulfill({
      json: {
        project: PROJECT,
        envName: "preview",
        catalogVersion: hash("f"),
        deployed: { buildHash: hash("a"), revision: 8 },
        upgradeAvailable: true,
        highest: "major",
        bricks: MAJORS.map((m) => ({ id: m.brick, from: m.from, to: m.to, kind: "major" })),
        requiresAcknowledgement: ACKS,
        review,
      },
    }),
  );
  await page.route(/\/api\/projects\/acme-saas\/openapi\.json(\?.*)?$/, (route) =>
    route.fulfill({ json: { openapi: "3.1.0", info: { title: PROJECT, version: "9" }, paths: {} } }),
  );
  await page.route(/\/api\/projects\/acme-saas\/environments\/(preview|production)\/(plan|deploy|promote)(\?.*)?$/, async (route: Route) => {
    const [, envName, kind] = /\/environments\/(preview|production)\/(plan|deploy|promote)/.exec(route.request().url())! as unknown as [
      string,
      "preview" | "production",
      Sent["route"],
    ];
    const body = (route.request().postDataJSON() ?? {}) as Record<string, unknown>;
    const acks = Array.isArray(body.acknowledgeUpgrades) ? (body.acknowledgeUpgrades as string[]) : [];
    const majors = refusal(acks);
    const record = (status: number, json: unknown) => {
      sent.push({ route: kind, envName, body, status });
      return route.fulfill({ status, json });
    };
    if (majors) return record(422, majors);
    if (kind === "plan") return record(200, plan(envName));
    const names = Array.isArray(body.confirmedMigrationNames) ? (body.confirmedMigrationNames as string[]) : [];
    if (body.confirmDestructive !== true || !names.includes(MIGRATION)) {
      return record(422, {
        ok: false,
        error: { code: "DESTRUCTIVE_MIGRATION_CONFIRMATION_REQUIRED", message: "m", destructiveWarnings: WARNINGS, requiredMigrationNames: [MIGRATION] },
      });
    }
    return record(200, {
      ok: true,
      deployId: `dep_e2e_11_4_${envName}`,
      project: PROJECT,
      envName,
      revision: 9,
      buildHash: hash("b"),
      action: "update",
      reusedCachedBuild: kind === "promote",
      assembleCount: kind === "promote" ? 0 : 1,
      liveWithoutRedeploy: false,
      noChanges: false,
      ...(kind === "promote" ? { promotedFromEnv: "preview" } : {}),
      steps: [],
      deployment: { url: `https://px-${PROJECT}-${envName}.example.dev`, buildHash: hash("b") },
    });
  });
  return sent;
}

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
  await expect(page.getByTestId("project-switcher")).toHaveAttribute("data-project", PROJECT);
}

/** Axe (WCAG 2.2 AA) and the tells check on the open sheet. */
async function checkSheet(page: Page, label: string) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).include("[data-slot=sheet]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  const serious = axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(
    serious.map((v) => v.id),
    `${label}: ${JSON.stringify(serious.map((v) => v.nodes.map((n) => [n.target, n.failureSummary])))}`,
  ).toEqual([]);
  expect(await measureTells(page, "[data-slot=sheet]")).toEqual([]);
}

/** Ticks each major's box in the panel and acknowledges them. */
async function acknowledgeAll(page: Page) {
  for (const m of MAJORS) await page.getByTestId(`deploy-plan-upgrade-ack-checkbox-${m.brick}`).check();
  await page.getByTestId("deploy-plan-upgrade-ack-confirm").click();
}

test.describe("Story 11.4: upgrade acknowledgements and the destructive confirm in the deploy plan sheet", () => {
  test("acknowledges the majors, confirms the deleted data inline, deploys, promotes the cached build and downloads the OpenAPI file", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    const sent = await stubStudio(page);
    await signIn(page);

    // ---- Preview: the top bar's Deploy opens the sheet; the plan is refused for the majors
    await page.getByTestId("deploy-button").click();
    const sheet = page.getByTestId("deploy-plan-sheet");
    await expect(sheet).toHaveAttribute("data-env", "preview", { timeout: 15_000 });
    const deploy = page.getByTestId("deploy-plan-deploy");
    const reason = page.getByTestId("deploy-plan-reason");
    const panel = page.getByTestId("deploy-plan-upgrade-ack");
    await expect(panel).toBeVisible({ timeout: 15_000 });
    for (const m of MAJORS) await expect(panel).toContainText(`${m.brick}: ${m.from} → ${m.to} (major)`);
    await expect(deploy).toBeDisabled();
    await expect(reason).toHaveText("Acknowledge the major upgrade first");
    // No legacy full plan, no review dialog, no dialog on the sheet
    await expect(page.getByTestId("deploy-plan-modal")).toHaveCount(0);
    await expect(page.getByTestId("upgrade-review-dialog")).toHaveCount(0);
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await checkSheet(page, "Sheet asking for the major acknowledgements");

    // Acknowledged: planned again with them; the data the deploy deletes still needs its confirm
    await acknowledgeAll(page);
    await expect(page.getByTestId("deploy-plan-acknowledged-upgrades")).toContainText(ACKS.join(", "));
    await expect.poll(() => sent.filter((r) => r.route === "plan" && r.status === 200).map((r) => r.body.acknowledgeUpgrades)).toContainEqual(ACKS);
    const guard = page.getByTestId("destructive-migration-guard");
    await expect(guard).toBeVisible();
    await expect(guard).toContainText("legacy_notes");
    await expect(guard.locator('[data-kind="drop_table"]')).toHaveCount(1);
    await expect(deploy).toBeDisabled();
    await expect(reason).toHaveText("Confirm the data that will be deleted first");
    // A click on the disabled Deploy sends nothing
    await deploy.click({ force: true });
    expect(sent.filter((r) => r.route === "deploy")).toEqual([]);
    await checkSheet(page, "Sheet with the destructive confirm");

    // ---- The OpenAPI file of the plan's revision
    const openApi = page.getByTestId("download-openapi-btn");
    await expect(openApi).toHaveAttribute("data-openapi-url", `/api/projects/${PROJECT}/openapi.json?rev=9`);
    const download = page.waitForEvent("download");
    await openApi.click();
    const file = await download;
    expect(file.suggestedFilename()).toBe(`${PROJECT}-openapi.json`);
    await expect(page.getByTestId("deploy-plan-openapi-error")).toHaveCount(0);

    // Confirmed inline: Deploy sends the acknowledgements and every migration named, once
    const confirm = page.getByTestId("destructive-migration-confirm-checkbox");
    await confirm.check();
    await expect(deploy).toBeEnabled();
    await expect(reason).toHaveText("Deploys revision r9 to Preview.");
    await deploy.click();
    await expect(sheet).toHaveAttribute("data-state", "deployed", { timeout: 15_000 });
    await expect(page.getByTestId("deploy-plan-progress")).toContainText("Preview now runs revision r9.");
    expect(
      sent.filter((r) => r.route === "deploy").map((r) => [r.status, r.body.acknowledgeUpgrades, r.body.confirmDestructive, r.body.confirmedMigrationNames]),
    ).toEqual([[200, ACKS, true, [MIGRATION]]]);
    await checkSheet(page, "Sheet after the deploy");
    await page.getByTestId("deploy-plan-cancel").click();
    await expect(sheet).toHaveCount(0);

    // ---- Production: promotes Preview's cached build (nothing rebuilt), after the same acknowledgement and confirm
    await page.evaluate((project) => window.dispatchEvent(new CustomEvent("studio:open-deploy", { detail: { project, envName: "production" } })), PROJECT);
    await expect(sheet).toHaveAttribute("data-env", "production", { timeout: 15_000 });
    await expect(panel).toBeVisible({ timeout: 15_000 });
    await acknowledgeAll(page);
    await expect(page.getByTestId("deploy-plan-reused-build")).toHaveText(`Promotes Preview's build ${hash("b").slice(0, 12)}. Nothing is rebuilt.`);
    await expect(deploy).toBeDisabled();
    await confirm.check();
    await expect(deploy).toBeEnabled();
    await deploy.click();
    await expect(sheet).toHaveAttribute("data-state", "deployed", { timeout: 15_000 });
    await expect(page.getByTestId("deploy-plan-progress")).toContainText(
      `Production now runs revision r9, promoted from Preview's build ${hash("b").slice(0, 12)}.`,
    );
    expect(sent.filter((r) => r.route === "promote").map((r) => [r.status, r.body.acknowledgeUpgrades, r.body.confirmedMigrationNames])).toEqual([
      [200, ACKS, [MIGRATION]],
    ]);
    // Never a plain deploy to production: a promote, once
    expect(sent.filter((r) => r.route === "deploy" && r.envName === "production")).toEqual([]);
    await checkSheet(page, "Production sheet after the promote");

    expect(pageErrors).toEqual([]);
  });
});
