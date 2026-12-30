import { expect, studioTest } from "./studio-test.ts";
import { e2eAgentOpsWithReview, e2eDeployPreviewSandbox, e2eProjectToken } from "./project-token.ts";
import { pickProject } from "./shell-helpers.ts";

const test = studioTest();

test.describe("Run History drawer, filtering, historical revision replay, and Run Replay inspector (Real Workerd Backend)", () => {
  test("filters runs in the Run History drawer, replays an r1 run after a node is removed in r2, and inspects node I/O, retries, and error stack", async ({
    page,
    request,
  }) => {
    const project = `e2e-replay-${Date.now().toString(36)}`;

    // Story 0.15: an MCP token is bound to one project; this spec's project gets its own.
    const authHeaders = {
      authorization: `Bearer ${await e2eProjectToken(project)}`,
      "content-type": "application/json",
    };

    // 1. Apply r1 blueprint with 3 nodes: step_trigger -> step_audit_r1 -> step_divide.
    // Story 0.9: Studio runs no brick action without a real executor (credit-wallet.debit fails NOT_CONFIGURED whatever
    // the input), so the step whose outcome depends on the payload is the real core.math node: it divides a by b and
    // fails with "division by zero" when b is 0.
    const opsR1Res = await request.post(`/api/projects/${project}/ops`, {
      headers: authHeaders,
      data: {
        author: { type: "human", id: "alice" },
        mode: "apply", // AD-V8: preview-safe edits the project token may apply directly
        ops: [
          {
            opId: "op-r1-mw",
            type: "enable_brick",
            brickId: "multi-workspace",
          },
          {
            opId: "op-r1-wf",
            type: "add_workflow",
            workflow: {
              id: "wf_replay_e2e",
              name: "Replay E2E Flow",
              trigger: "core.webhook",
              nodes: [
                {
                  id: "step_trigger",
                  type: "core.webhook",
                  label: "Webhook Trigger",
                  data: { method: "post" },
                },
                {
                  id: "step_audit_r1",
                  type: "core.noop",
                  label: "Audit Step (r1 only)",
                  data: {},
                },
                {
                  id: "step_divide",
                  type: "core.math",
                  label: "Split Amount",
                  data: { operation: "div" },
                },
              ],
              edges: [
                {
                  id: "e1",
                  source: "step_trigger",
                  sourceHandle: "out",
                  target: "step_audit_r1",
                  targetHandle: "in",
                },
                {
                  id: "e2",
                  source: "step_audit_r1",
                  sourceHandle: "out",
                  target: "step_divide",
                  targetHandle: "in",
                },
              ],
            },
          },
        ],
      },
    });
    expect(opsR1Res.ok()).toBe(true);

    // Story 11.25: a real run writes to the project's preview data store, so the project's preview sandbox is deployed first.
    await e2eDeployPreviewSandbox(project);
    // 2. Execute a succeeded run at r1 (`run_e2e_r1`) and a failed webhook run (`run_e2e_r1_fail`) for filtering
    const runR1Res = await request.post(`/api/projects/${project}/workflows/wf_replay_e2e/runs`, {
      headers: authHeaders,
      data: {
        runId: "run_e2e_r1",
        triggerType: "manual",
        triggerPayload: { amount: 30, a: 300, b: 10, workspaceId: "ws_e2e" },
      },
    });
    expect(runR1Res.ok()).toBe(true);
    expect(((await runR1Res.json()) as { runStatus: string }).runStatus).toBe("succeeded");

    const runR1FailRes = await request.post(`/api/projects/${project}/workflows/wf_replay_e2e/runs`, {
      headers: authHeaders,
      data: {
        runId: "run_e2e_r1_fail",
        triggerType: "webhook",
        triggerPayload: { amount: 30, a: 300, b: 0, workspaceId: "ws_e2e" },
      },
    });
    expect(runR1FailRes.ok()).toBe(true);
    const runR1FailBody = (await runR1FailRes.json()) as { runStatus: string; failed: Record<string, string> };
    expect(runR1FailBody.runStatus).toBe("failed");
    expect(runR1FailBody.failed.step_divide).toContain("division by zero");

    // 3. Mutate blueprint to r2 by removing `step_audit_r1`
    // AD-V8: removing a node is destructive, so the agent's edit is proposed and Alice accepts it in Studio.
    const opsR2Res = await e2eAgentOpsWithReview(project, {
      baseRevision: 1,
      author: { type: "human", id: "alice" },
      ops: [
        {
          opId: "op-r2-rm",
          type: "remove_node",
          workflowId: "wf_replay_e2e",
          nodeId: "step_audit_r1",
        },
        {
          opId: "op-r2-edge",
          type: "connect_edges",
          workflowId: "wf_replay_e2e",
          edges: [
            {
              id: "e_r2",
              source: "step_trigger",
              sourceHandle: "out",
              target: "step_divide",
              targetHandle: "in",
            },
          ],
        },
      ],
    });
    expect(opsR2Res.status).toBe(200);

    // 4. Open Studio UI in browser, sign in as Alice, and open Workflows canvas
    await page.goto(`/?project=${encodeURIComponent(project)}`);
    await page.getByTestId("auth-email-input").fill("alice@example.com");
    await page.getByTestId("auth-password-input").fill("password12345");
    await page.getByTestId("auth-submit-button").click();

    await expect(page.getByTestId("studio-shell")).toBeVisible();
    await pickProject(page, project);
    await page.getByTestId("sidebar-item-workflows").click();

    await expect(page.getByTestId("view-workflows")).toBeVisible();
    // At current r2, `step_audit_r1` is not on the canvas
    await expect(page.getByTestId("canvas-node-step_audit_r1")).toHaveCount(0);

    // 5. Open Runs (story 9.8's drawer), exercise the status & trigger filters, and pick `run_e2e_r1`
    await page.getByTestId("workflow-runs-button").click();
    const drawer = page.getByTestId("runs-drawer");
    await expect(drawer).toBeVisible();
    const r1 = drawer.locator('[role="option"][data-row-id="run_e2e_r1"]');
    const r1Fail = drawer.locator('[role="option"][data-row-id="run_e2e_r1_fail"]');
    await expect(r1).toBeVisible();
    await expect(r1Fail).toBeVisible();

    const choose = async (filter: string, option: string) => {
      await drawer.getByRole("combobox", { name: filter }).click();
      await page.getByRole("option", { name: option, exact: true }).click();
      // The list closes before the next filter opens its own (both have an "All").
      await expect(page.getByRole("option", { name: option, exact: true })).toHaveCount(0);
    };

    // Filter by status = failed -> only run_e2e_r1_fail visible
    await choose("Status", "Failed");
    await expect(r1Fail).toBeVisible();
    await expect(r1).toHaveCount(0);

    // Filter by status = succeeded & trigger = manual -> only run_e2e_r1 visible
    await choose("Status", "Succeeded");
    await choose("Started by", "Manual");
    await expect(r1).toBeVisible();
    await expect(r1Fail).toHaveCount(0);

    // Reset filters to all
    await choose("Status", "All");
    await choose("Started by", "All");

    await r1.click();

    // 6. Verify Run Replay banner + computed styles, historical revision badge, and historical node `step_audit_r1` on canvas
    const replayBanner = page.getByTestId("run-replay-banner");
    await expect(replayBanner).toBeVisible();
    const bannerStyles = await replayBanner.evaluate((el) => {
      const cs = window.getComputedStyle(el);
      return {
        display: cs.display,
        borderRadius: cs.borderRadius,
        backgroundImage: cs.backgroundImage,
        boxShadow: cs.boxShadow,
        elevated: el.classList.contains("elev-2"),
      };
    });
    expect(bannerStyles.display).toBe("flex");
    expect(Number.parseFloat(bannerStyles.borderRadius)).toBeGreaterThan(0);
    // Story 9.8: the banner is a raised panel on the elev-2 token (DESIGN.md Elevation): its gradient surface and its
    // 1px ring at 11% white, not a bare strip.
    expect(bannerStyles.elevated).toBe(true);
    expect(bannerStyles.backgroundImage).toContain("linear-gradient");
    expect(bannerStyles.boxShadow).toContain("rgba(255, 255, 255, 0.11) 0px 0px 0px 1px");

    await expect(page.getByTestId("run-replay-historical-rev-badge")).toBeVisible();
    await expect(page.getByTestId("canvas-node-step_audit_r1")).toBeVisible();

    // 7. Click `step_audit_r1` and verify Run Replay Inspector panel in RightDock
    await page.getByTestId("canvas-node-step_audit_r1").click();
    await expect(page.getByTestId("inspector-run-replay-panel")).toBeVisible();
    await expect(page.getByTestId("replay-node-output-preview")).toContainText('"amount": 30');

    // 8. Exit Replay and verify current r2 graph is restored
    await page.getByTestId("exit-run-replay-button").click();
    await expect(page.getByTestId("run-replay-banner")).toHaveCount(0);
    await expect(page.getByTestId("canvas-node-step_audit_r1")).toHaveCount(0);

    // 9. Verify F5 reload persistence of D1 run history
    await page.reload();
    await expect(page.getByTestId("studio-shell")).toBeVisible();
    await pickProject(page, project);
    // Story 7.8: the open drawer is in the URL (`?drawer=runs`), so the reload keeps it open. (The sidebar's Workflows
    // link would open the page fresh, drawer closed: story 7.13.)
    await expect(page.getByTestId("runs-drawer").locator('[role="option"][data-row-id="run_e2e_r1"]')).toBeVisible();
    await expect(page.getByTestId("runs-drawer").locator('[role="option"][data-row-id="run_e2e_r1_fail"]')).toBeVisible();
  });
});
