// Story 13.4 (honest statuses): acme-saas's Preview where the newest deploy failed. Its deploy history, newest first:
// r9 failed, r8 succeeded (live), r7 cancelled, r6 succeeded. Deploys never marks the failed deploy Live, and Roll back
// goes to r6, the last successful deploy before the live one, never to the failed or the cancelled one. History and
// Deploys read each deploy the same way: the failed one is "Failed" in both, the cancelled one "Cancelled", and neither
// is titled "Deployed revision N" or shown as a green Done. The phone's Deploys agrees. The environment and activity
// routes are answered here (rollback-data-stubs.ts answers the rollback's dry run); nothing reaches a deploy target.
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { stubRollbackDataStudio } from "./rollback-data-stubs.ts";
import { acmeEnvironments } from "./upgrade-ack-stubs.ts";
import { PHONE_VIEWPORT } from "./phone-guard.ts";

const test = studioTest();

const PROJECT = "acme-saas";
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
const hash = (c: string) => c.repeat(64);

/** Preview's deploys, newest first. */
const DEPLOYS = [
  { deployId: "dep_e2e_13_4_r9", revision: 9, status: "failed", at: minutesAgo(5), hash: "9" },
  { deployId: "dep_e2e_13_4_r8", revision: 8, status: "succeeded", at: minutesAgo(30), hash: "a" },
  { deployId: "dep_e2e_13_4_r7", revision: 7, status: "cancelled", at: minutesAgo(60), hash: "7" },
  { deployId: "dep_e2e_13_4_r6", revision: 6, status: "succeeded", at: minutesAgo(90), hash: "c" },
] as const;
const [FAILED, LIVE, CANCELLED, TARGET] = DEPLOYS;

function deployments() {
  return DEPLOYS.map((d, index) => ({
    deployId: d.deployId,
    versionNumber: DEPLOYS.length - index,
    versionLabel: `v${DEPLOYS.length - index}`,
    projectId: PROJECT,
    orgId: "org_e2e",
    envName: "preview",
    revision: d.revision,
    buildHash: hash(d.hash),
    codeHash: hash(d.hash),
    graphHash: hash(d.hash),
    action: "deploy",
    status: d.status,
    reusedCachedBuild: false,
    liveWithoutRedeploy: false,
    noChanges: false,
    rollbackFromDeploymentId: null,
    workerUrl: "https://px-acme-saas-preview.example.dev",
    versionId: `ver_${d.revision}`,
    databaseId: "db_e2e",
    actorId: "user_alice",
    steps: [],
    createdAt: d.at,
  }));
}

function activityEvents() {
  return DEPLOYS.map((d) => ({
    id: `deploy_${d.deployId}`,
    type: "deploy",
    action: "environment.deploy",
    project: PROJECT,
    revision: d.revision,
    timestamp: d.at,
    actor: { type: "human", id: "user:user_alice", displayId: "user_alice" },
    summary: `Deploy r${d.revision} to preview`,
    details: { deployId: d.deployId, env: "preview", status: d.status },
  }));
}

async function stubNewestFailed(page: Page): Promise<Array<Record<string, unknown>>> {
  const sent = await stubRollbackDataStudio(page);
  // Registered after the stubs above, so these answer first: Preview is live at r8 with the history above.
  await page.route(/\/api\/projects\/acme-saas\/environments(\?.*)?$/, (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const payload = acmeEnvironments();
    const preview = payload.environments[0]!;
    return route.fulfill({
      json: { ...payload, environments: [{ ...preview, deployedRev: LIVE.revision, buildHash: hash("a"), deployments: deployments() }] },
    });
  });
  await page.route(/\/api\/projects\/acme-saas\/environments\/preview\/deployments(\?.*)?$/, (route) =>
    route.fulfill({ json: { deployments: deployments() } }),
  );
  await page.route(/\/api\/projects\/acme-saas\/activity(\?.*)?$/, (route) =>
    route.fulfill({ json: { project: PROJECT, events: activityEvents(), total: DEPLOYS.length, filters: {} } }),
  );
  return sent;
}

async function signIn(page: Page) {
  const signedIn = await page.request.post("/api/auth/sign-in/email", { data: { email: "alice@example.com", password: "password12345" } });
  expect(signedIn.ok()).toBe(true);
}

/** The status word of each Deploys history row, newest first, and whether it says Live. */
async function deploysRows(page: Page) {
  const rows = page.getByTestId("deploys-history").locator("[data-slot=table-row]");
  await expect(rows).toHaveCount(DEPLOYS.length, { timeout: 15_000 });
  const out: Array<{ status: string; live: boolean }> = [];
  for (let i = 0; i < DEPLOYS.length; i += 1) {
    const tags = (await rows.nth(i).locator("[data-slot=tag]").allTextContents()).map((t) => t.trim());
    out.push({ status: tags[tags.length - 1]!, live: tags.includes("Live") });
  }
  return out;
}

test.describe("honest statuses (story 13.4)", () => {
  test("the newest deploy failed: it is not Live, Roll back goes to the last success before the live one, and History agrees", async ({ page }) => {
    test.setTimeout(120_000);
    const sent = await stubNewestFailed(page);
    await signIn(page);

    // Deploys: the failed newest deploy is not Live; r8, the newest success, is.
    await page.goto(`/p/${PROJECT}/deploys?env=preview`);
    await expect(page.getByTestId("view-deploys")).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
    const rows = await deploysRows(page);
    expect(rows).toEqual([
      { status: "Failed", live: false },
      { status: "Succeeded", live: true },
      { status: "Cancelled", live: false },
      { status: "Succeeded", live: false },
    ]);
    const history = page.getByTestId("deploys-history");
    // Roll back to this is offered only on r6: not on the failed, the live or the cancelled deploy.
    await expect(history.getByRole("button", { name: `More actions for v4, r${FAILED.revision}` })).toHaveCount(0);
    await expect(history.getByRole("button", { name: `More actions for v3, r${LIVE.revision}` })).toHaveCount(0);
    await expect(history.getByRole("button", { name: `More actions for v2, r${CANCELLED.revision}` })).toHaveCount(0);
    await expect(history.getByRole("button", { name: `More actions for v1, r${TARGET.revision}` })).toBeVisible();

    // The card's Roll back goes to r6 (the last success before the live r8), not to the failed or cancelled deploy.
    await page.getByTestId("deploys-env-rollback-preview").click();
    const sheet = page.getByRole("dialog", { name: "Roll back Preview" });
    await expect(sheet.getByTestId("rollback-target-summary")).toContainText(`v1 · r${TARGET.revision}`);
    await expect.poll(() => sent.length, { timeout: 15_000 }).toBeGreaterThan(0);
    expect(sent[0]).toMatchObject({ targetDeploymentId: TARGET.deployId, dryRun: true });
    expect(sent.map((b) => b.targetDeploymentId)).not.toContain(FAILED.deployId);
    await page.keyboard.press("Escape");
    await expect(sheet).toBeHidden();

    // History reads the same deploys the same way: titles true to how each ended, the same words as Deploys.
    await page.goto(`/p/${PROJECT}/history?type=deploys`);
    const list = page.locator('[data-testid="view-history"]').getByRole("listbox", { name: "Changes and deploys" });
    const row = (title: string) => list.getByRole("option").filter({ hasText: title });
    await expect(row(`Deploying revision ${FAILED.revision} to preview failed`)).toBeVisible({ timeout: 15_000 });
    await expect(row(`Deploying revision ${FAILED.revision} to preview failed`).locator("[data-slot=tag]")).toHaveText(rows[0]!.status);
    await expect(row(`Deploying revision ${CANCELLED.revision} to preview was cancelled`).locator("[data-slot=tag]")).toHaveText(rows[2]!.status);
    await expect(row(`Deployed revision ${LIVE.revision} to preview`)).toBeVisible();
    await expect(list.getByRole("option").filter({ hasText: `Deployed revision ${FAILED.revision}` })).toHaveCount(0);
    await expect(list.getByRole("option").filter({ hasText: `Deployed revision ${CANCELLED.revision}` })).toHaveCount(0);

    // The detail of each: its tag is the Deploys word, never a green Done.
    for (const [deploy, word] of [
      [FAILED, rows[0]!.status],
      [CANCELLED, rows[2]!.status],
      [LIVE, rows[1]!.status],
    ] as const) {
      await page.goto(`/p/${PROJECT}/history?type=deploys&deploy=${deploy.deployId}`);
      const detail = page.getByTestId("history-detail");
      await expect(detail).toHaveAttribute("data-deploy-id", deploy.deployId, { timeout: 15_000 });
      await expect(detail.locator("[data-slot=tag]")).toHaveText(word);
      await expect(detail).not.toContainText("Done");
    }
    await expect(page.getByTestId("history-detail").locator("[data-slot=tag]")).toHaveAttribute("data-status", "ok");
  });

  test("on the phone, the failed newest deploy is not Live either", async ({ page }) => {
    await stubNewestFailed(page);
    await signIn(page);
    await page.setViewportSize(PHONE_VIEWPORT);
    await page.goto(`/p/${PROJECT}/deploys?env=preview`);
    await expect(page.getByTestId("phone-deploys")).toHaveAttribute("data-state", "ready", { timeout: 15_000 });
    await expect(page.getByTestId(`phone-deploys-row-${FAILED.deployId}`)).toHaveAttribute("data-live", "false");
    await expect(page.getByTestId(`phone-deploys-row-${FAILED.deployId}`)).toContainText("Failed");
    await expect(page.getByTestId(`phone-deploys-row-${LIVE.deployId}`)).toHaveAttribute("data-live", "true");
    await expect(page.getByTestId(`phone-deploys-row-${CANCELLED.deployId}`)).toHaveAttribute("data-live", "false");
    await expect(page.getByTestId(`phone-deploys-row-${CANCELLED.deployId}`)).toContainText("Cancelled");
  });
});
