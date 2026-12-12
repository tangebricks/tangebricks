// Story 11.25, live: on a deployed Studio, a test run in a brand-new project (never deployed, no sandbox) passes. It
// writes to the project's own test data store, a SandboxDO named from the project, made on the first test ("Preparing a
// test space") and kept for 3 days after the last test. The result says it ran on test data; a second test reuses the
// store; a schema change rebuilds it; another project has none of its own; a real preview run, with no preview, answers
// PREVIEW_NOT_DEPLOYED and still no sandbox exists. Runs only when STUDIO_LIVE_URL is set:
//
//   STUDIO_LIVE_URL=<url> npx playwright test --project live --workers=1 apps/studio-web/e2e-live/test-data-store.live.spec.ts
//
// Set STUDIO_LIVE_RESULT to a file path to have the run's observations written there as JSON (the host is not in it).
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { newProject } from "../e2e/shell-helpers.ts";
import { retryWhenUnreachable } from "./session-retry.ts";

const liveUrl = process.env.STUDIO_LIVE_URL;

test.skip(!liveUrl, "STUDIO_LIVE_URL is not set");
test.use({ baseURL: liveUrl, extraHTTPHeaders: {} });

const WORKFLOW = {
  id: "wf-test-data",
  name: "Test data flow",
  nodes: [
    { id: "node-trigger", type: "trigger.manual", label: "Manual Trigger", data: {} },
    { id: "node-pick", type: "transform.pick", label: "Pick Title", data: { path: "title" } },
  ],
  edges: [{ id: "edge-1", source: "node-trigger", target: "node-pick", sourceHandle: "out", targetHandle: "in" }],
};

type TestData = { exists: false } | { exists: true; createdAt: string; lastUsedAt: string; expiresAt: string };

async function signUp(page: Page, email: string, project: string) {
  retryWhenUnreachable(page);
  await page.goto(`/?newProject=${project}`);
  await expect(page.getByTestId("auth-screen")).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("auth-tab-signup").click();
  await page.getByTestId("auth-name-input").fill("Test data owner");
  await page.getByTestId("auth-email-input").fill(email);
  await page.getByTestId("auth-password-input").fill(`pw-${randomBytes(12).toString("hex")}`);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 30_000 });
  await newProject(page);
  await expect(page.getByTestId("project-switcher")).toHaveAttribute("data-project", project, { timeout: 30_000 });
}

test("a test run in a brand-new project writes to its own test data store on the deployed Studio", async ({ page }) => {
  test.setTimeout(300_000);
  const suffix = randomBytes(4).toString("hex");
  const project = `test-data-${suffix}`;
  const other = `test-data-other-${suffix}`;
  const origin = new URL(liveUrl!).origin;
  const result: Record<string, unknown> = { project };
  // What the page saw fail (a 5xx, or a 404 from an edge that does not know the Worker yet), by path and status only (no host, no body), so a failure can be read from the result.
  const failedApi: Array<{ path: string; status: number }> = [];
  page.on("response", (res) => {
    const url = new URL(res.url());
    if (url.pathname.startsWith("/api/") && (res.status() >= 500 || res.status() === 404)) failedApi.push({ path: url.pathname, status: res.status() });
  });
  // A project load the server fails (studio-api's known intermittent 5xx) shows "Could not load" with Try again; the spec
  // clicks it, as a visitor would, and counts it.
  let projectLoadRetries = 0;
  await page.addLocatorHandler(page.getByTestId("project-load-error"), async (alert) => {
    projectLoadRetries += 1;
    await alert.getByTestId("project-load-retry").click();
    await expect(alert).toHaveCount(0, { timeout: 30_000 });
  });
  const writeResult = () => {
    Object.assign(result, { failedApi, projectLoadRetries });
    if (process.env.STUDIO_LIVE_RESULT) writeFileSync(process.env.STUDIO_LIVE_RESULT, `${JSON.stringify(result, null, 2)}\n`);
  };
  page.on("close", writeResult);

  const post = async (path: string, data: unknown) => page.request.post(path, { headers: { origin }, data, timeout: 120_000 });
  const testData = async (p: string): Promise<TestData> => {
    const res = await page.request.get(`/api/projects/${p}/test-data`);
    expect(res.status(), await res.text()).toBe(200);
    return ((await res.json()) as { testData: TestData }).testData;
  };
  const sandbox = async (p: string) => ((await (await page.request.get(`/api/projects/${p}/sandbox`)).json()) as { sandbox: unknown }).sandbox;

  await signUp(page, `test-data-${suffix}@example.com`, project);
  const ops = await post(`/api/projects/${project}/ops`, {
    summary: "Add a workflow",
    ops: [{ opId: `op-wf-${suffix}`, type: "add_workflow", workflow: WORKFLOW }],
  });
  expect(ops.status(), await ops.text()).toBeLessThan(300);

  result.before = { testData: await testData(project), sandbox: await sandbox(project) };
  expect((result.before as { testData: TestData }).testData.exists).toBe(false);
  expect((result.before as { sandbox: unknown }).sandbox).toBeNull();

  // The first test, through the Test popover: held until "Preparing a test space" shows, then it passes on test data.
  await page.goto(`/p/${project}/workflows/${WORKFLOW.id}`);
  await expect(page.getByTestId("view-workflows")).toBeVisible({ timeout: 30_000 });
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const runsPath = `**/api/projects/${project}/workflows/${WORKFLOW.id}/runs`;
  await page.route(runsPath, async (route) => {
    await held;
    await route.continue();
  });
  await page.getByTestId("workflow-test-button").click();
  await page.getByTestId("workflow-test-payload").fill(JSON.stringify({ title: "Hello" }, null, 2));
  const firstResponse = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname.endsWith(`/workflows/${WORKFLOW.id}/runs`), {
    timeout: 120_000,
  });
  const started = Date.now();
  await page.getByTestId("workflow-test-run").click();
  await expect(page.getByTestId("workflow-test-preparing").getByText("Preparing a test space…", { exact: true })).toBeVisible({ timeout: 30_000 });
  result.preparingShown = true;
  release();
  const first = (await (await firstResponse).json()) as { mode?: string; dataStore?: string; runStatus?: string };
  result.firstTest = { status: first.runStatus, mode: first.mode, dataStore: first.dataStore, ms: Date.now() - started };
  expect(first).toMatchObject({ mode: "test", dataStore: "test", runStatus: "succeeded" });
  await expect(page.getByTestId("workflow-test-result")).toHaveAttribute("data-passed", "true", { timeout: 60_000 });
  await expect(page.getByTestId("workflow-test-data-store")).toHaveText(
    "Ran on test data, apart from your preview. Test data is cleared after 3 days without a test.",
  );
  await expect(page.getByTestId("workflow-test-preparing")).toHaveCount(0);
  await page.unroute(runsPath);

  const made = await testData(project);
  expect(made.exists).toBe(true);
  if (!made.exists) throw new Error("unreachable");
  const idleHours = (Date.parse(made.expiresAt) - Date.parse(made.lastUsedAt)) / 3_600_000;
  result.afterFirst = { exists: true, idleHours, sandbox: await sandbox(project) };
  expect(idleHours).toBe(72);
  expect(await sandbox(project)).toBeNull();

  // A second test reuses the store (same createdAt, later lastUsedAt) and shows no preparing state.
  await page.getByTestId("workflow-test-run").click();
  await expect(page.getByTestId("workflow-test-result")).toHaveAttribute("data-passed", "true", { timeout: 60_000 });
  await expect(page.getByTestId("workflow-test-preparing")).toHaveCount(0);
  const reused = await testData(project);
  if (!reused.exists) throw new Error("the test data went away");
  result.second = { sameStore: reused.createdAt === made.createdAt, lastUsedMoved: Date.parse(reused.lastUsedAt) > Date.parse(made.lastUsedAt) };
  expect(reused.createdAt).toBe(made.createdAt);
  expect(Date.parse(reused.lastUsedAt)).toBeGreaterThan(Date.parse(made.lastUsedAt));

  // A schema change (a brick with tables of its own) rebuilds the store on the next test.
  const entity = await post(`/api/projects/${project}/ops`, {
    summary: "Turn on workspaces",
    ops: [{ opId: `op-mw-${suffix}`, type: "enable_brick", brickId: "multi-workspace", config: {} }],
  });
  result.schemaChangeStatus = entity.status();
  expect(entity.status(), await entity.text()).toBeLessThan(300);
  const rebuildRes = await post(`/api/projects/${project}/workflows/${WORKFLOW.id}/runs`, { mode: "test", triggerPayload: { title: "Again" } });
  expect(rebuildRes.status(), await rebuildRes.text()).toBe(200);
  const rebuilt = await testData(project);
  if (!rebuilt.exists) throw new Error("the test data went away");
  result.rebuilt = { newStore: rebuilt.createdAt !== made.createdAt };
  expect(rebuilt.createdAt).not.toBe(made.createdAt);

  // Another project of the same user has no test data of its own until it tests.
  const otherCreated = await post(
    `/api/orgs/${((await (await page.request.get("/api/orgs")).json()) as { orgs: Array<{ id: string }> }).orgs[0]!.id}/projects`,
    {
      project: other,
    },
  );
  expect(otherCreated.status(), await otherCreated.text()).toBeLessThan(300);
  result.otherProject = { testData: await testData(other) };
  expect((await testData(other)).exists).toBe(false);

  // A real preview run with no preview: its own code, and still no sandbox was made.
  const real = await post(`/api/projects/${project}/workflows/${WORKFLOW.id}/runs`, { triggerPayload: { title: "Real" } });
  const realBody = (await real.json()) as { error?: { code?: string } };
  result.realRun = { status: real.status(), code: realBody.error?.code ?? null };
  expect(real.status()).toBe(503);
  expect(realBody.error?.code).toBe("PREVIEW_NOT_DEPLOYED");
  expect(await sandbox(project)).toBeNull();
  result.sandboxAtEnd = null;

  writeResult();
});
