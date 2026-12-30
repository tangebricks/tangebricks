// Story 11.25: a test run writes to the project's own test data, apart from the preview, so Test works in a brand-new
// project that has never been deployed. The first test makes that store ("Preparing a test space"), the result says it
// ran on test data, and a test whose request fails takes its queued steps and "Started workflow run" back.
import { randomBytes } from "node:crypto";
import { expect, studioTest } from "./studio-test.ts";
import type { APIRequestContext } from "@playwright/test";

const test = studioTest();

const WORKFLOW = {
  id: "wf-test-data",
  name: "Test data flow",
  nodes: [
    { id: "node-trigger", type: "trigger.manual", label: "Manual Trigger", data: {} },
    { id: "node-pick", type: "transform.pick", label: "Pick Title", data: { path: "title" } },
  ],
  edges: [{ id: "edge-1", source: "node-trigger", target: "node-pick", sourceHandle: "out", targetHandle: "in" }],
};

/** A user of its own, with a fresh org and a brand-new project (no preview, no sandbox) holding one workflow. */
async function signUpWithNewProject(request: APIRequestContext): Promise<{ project: string; orgId: string }> {
  const id = `${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
  const email = `test-data-${id}@example.com`;
  const password = "testdatapassword123";
  const signUp = await request.post("/api/auth/sign-up/email", { data: { name: "Test Data Check", email, password } });
  expect(signUp.ok(), await signUp.text()).toBe(true);
  const signIn = await request.post("/api/auth/sign-in/email", { data: { email, password } });
  expect(signIn.ok(), await signIn.text()).toBe(true);
  const org = await request.post("/api/orgs", { data: { name: "Test Data Org", slug: `test-data-${id}` } });
  expect(org.ok(), await org.text()).toBe(true);
  const orgId = ((await org.json()) as { org: { id: string } }).org.id;
  const project = `test-data-${id}`;
  const created = await request.post(`/api/orgs/${encodeURIComponent(orgId)}/projects`, { data: { project } });
  expect(created.ok(), await created.text()).toBe(true);
  const ops = await request.post(`/api/projects/${project}/ops`, {
    data: {
      author: { type: "human", id: "test-data-check" },
      summary: "Add a workflow",
      ops: [{ opId: `op-${id}`, type: "add_workflow", workflow: WORKFLOW }],
    },
  });
  expect(ops.ok(), await ops.text()).toBe(true);
  return { project, orgId };
}

test.describe("Story 11.25: test runs get their own per-project test data store", () => {
  test("Test passes in a brand-new project with no preview, says it is preparing a test space and ran on test data; a failed request takes the queued steps back", async ({
    page,
  }) => {
    const { project } = await signUpWithNewProject(page.request);

    // Nothing has made the test data yet, and the project has no preview.
    const before = await page.request.get(`/api/projects/${project}/test-data`);
    expect(before.ok(), await before.text()).toBe(true);
    expect(((await before.json()) as { testData: { exists: boolean } }).testData.exists).toBe(false);
    const sandbox = await page.request.get(`/api/projects/${project}/sandbox`);
    expect(((await sandbox.json()) as { sandbox: unknown }).sandbox).toBeNull();

    await page.goto(`/p/${project}/workflows/${WORKFLOW.id}`);
    await expect(page.getByTestId("view-workflows")).toBeVisible({ timeout: 15_000 });

    // 1. The run request fails: while it is held the steps show queued, and when it fails they are taken back.
    let releaseFailure: () => void = () => {};
    const failureHeld = new Promise<void>((resolve) => (releaseFailure = resolve));
    await page.route(`**/api/projects/${project}/workflows/${WORKFLOW.id}/runs`, async (route) => {
      await failureHeld;
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "e2e: the run request failed" } }),
      });
    });
    await page.getByTestId("workflow-test-button").click();
    await page.getByTestId("workflow-test-payload").fill(JSON.stringify({ title: "Hello" }, null, 2));
    await page.getByTestId("workflow-test-run").click();
    await expect(page.getByTestId("node-telemetry-badge-node-pick")).toHaveAttribute("data-status", "queued");
    await expect(page.getByTestId("live-sync-announcer")).toContainText("Started workflow run");
    releaseFailure();
    await expect(page.getByTestId("workflow-test-request-error")).toBeVisible();
    for (const id of ["node-trigger", "node-pick"]) {
      const badge = page.getByTestId(`node-telemetry-badge-${id}`);
      if ((await badge.count()) > 0) await expect(badge).not.toHaveAttribute("data-status", "queued");
    }
    await expect(page.getByTestId("live-sync-announcer")).not.toContainText("Started workflow run");
    await page.unroute(`**/api/projects/${project}/workflows/${WORKFLOW.id}/runs`);

    // 2. The real request: held long enough to see "Preparing a test space", then it passes on test data.
    let releaseRun: () => void = () => {};
    const runHeld = new Promise<void>((resolve) => (releaseRun = resolve));
    await page.route(`**/api/projects/${project}/workflows/${WORKFLOW.id}/runs`, async (route) => {
      await runHeld;
      await route.continue();
    });
    await page.getByTestId("workflow-test-run").click();
    await expect(page.getByTestId("workflow-test-preparing").getByText("Preparing a test space…", { exact: true })).toBeVisible();
    releaseRun();
    await expect(page.getByTestId("workflow-test-result")).toHaveAttribute("data-passed", "true", { timeout: 15_000 });
    await expect(page.getByTestId("workflow-test-data-store")).toHaveText(
      "Ran on test data, apart from your preview. Test data is cleared after 3 days without a test.",
    );
    await expect(page.getByTestId("workflow-test-preparing")).toHaveCount(0);
    await expect(page.getByTestId("workflow-test-request-error")).toHaveCount(0);
    await expect(page.getByTestId("node-telemetry-badge-node-pick")).toHaveAttribute("data-status", "succeeded");
    await page.unroute(`**/api/projects/${project}/workflows/${WORKFLOW.id}/runs`);

    // The test data now exists; the project still has no preview (no deploy, no sandbox).
    const after = await page.request.get(`/api/projects/${project}/test-data`);
    expect(((await after.json()) as { testData: { exists: boolean } }).testData.exists).toBe(true);
    const sandboxAfter = await page.request.get(`/api/projects/${project}/sandbox`);
    expect(((await sandboxAfter.json()) as { sandbox: unknown }).sandbox).toBeNull();

    // A second test reuses the store: no preparing state.
    await page.getByTestId("workflow-test-run").click();
    await expect(page.getByTestId("workflow-test-result")).toHaveAttribute("data-passed", "true", { timeout: 15_000 });
    await expect(page.getByTestId("workflow-test-preparing")).toHaveCount(0);
  });
});
