import { expect, studioTest } from "./studio-test.ts";
import { pickWorkflow } from "./shell-helpers.ts";

const test = studioTest();

test.describe("Test Workflow Trigger & Live Canvas Node Highlighting (Real Backend E2E)", () => {
  test("triggers a branching 4-node workflow from Studio against the real preview backend and transitions canvas nodes through Succeeded / Skipped / Failed with edge item counts", async ({
    page,
  }) => {
    await page.goto("/");

    await page.getByTestId("auth-email-input").fill("alice@example.com");
    await page.getByTestId("auth-password-input").fill("password12345");
    await page.getByTestId("auth-submit-button").click();

    await expect(page.getByTestId("studio-shell")).toBeVisible();

    // Seed a branching 4-node workflow (wf-branching-e2e) on acme-saas via the real Studio API.
    // Story 0.9: Studio runs no brick action without a real executor (credit-wallet.debit fails NOT_CONFIGURED whatever
    // the payload), so the VIP branch's step is the real core.math node: a / b, failing with "division by zero" at b = 0.
    await page.evaluate(async () => {
      await fetch("/api/projects/acme-saas/ops", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          author: { type: "human", id: "alice" },
          summary: "Add branching 4-node workflow for live telemetry E2E",
          ops: [
            {
              opId: "e2e-enable-notif",
              type: "enable_brick",
              brickId: "in-app-notifications",
              config: {},
            },
            {
              opId: "e2e-add-branch-wf",
              type: "add_workflow",
              workflow: {
                id: "wf-branching-e2e",
                name: "VIP Order Branching Flow",
                nodes: [
                  {
                    id: "node_trigger",
                    type: "core.webhook",
                    label: "Order Webhook",
                    data: { method: "post" },
                  },
                  {
                    id: "node_if",
                    type: "core.if",
                    label: "Check VIP Tier",
                    data: { field: "tier", operator: "eq", value: "vip" },
                  },
                  {
                    id: "node_split_true",
                    type: "core.math",
                    label: "Split VIP Amount",
                    data: { operation: "div" },
                  },
                  {
                    id: "node_notify_false",
                    type: "in-app-notifications.send",
                    label: "Standard Tier Notice",
                    data: {},
                  },
                ],
                edges: [
                  {
                    id: "e_trig_if",
                    source: "node_trigger",
                    target: "node_if",
                    sourceHandle: "out",
                    targetHandle: "in",
                  },
                  {
                    id: "e_if_true",
                    source: "node_if",
                    target: "node_split_true",
                    sourceHandle: "true",
                    targetHandle: "in",
                  },
                  {
                    id: "e_if_false",
                    source: "node_if",
                    target: "node_notify_false",
                    sourceHandle: "false",
                    targetHandle: "in",
                  },
                ],
              },
            },
          ],
        }),
      });
    });

    // Navigate to Workflows view and select wf-branching-e2e
    await page.getByTestId("sidebar-item-workflows").click();
    await expect(page.getByTestId("view-workflows")).toBeVisible();
    await pickWorkflow(page, "wf-branching-e2e");

    // Story 9.7: the header's Test opens the sample payload; supply a VIP payload with a non-zero divisor
    await page.getByTestId("workflow-test-button").click();
    const payloadInput = page.getByTestId("workflow-test-payload");
    await payloadInput.fill(
      JSON.stringify(
        {
          tier: "vip",
          a: 120,
          b: 4,
          workspaceId: "ws_e2e_live",
        },
        null,
        2,
      ),
    );

    // Run the test (a test run: core steps really run, brick steps are not sent)
    await page.getByTestId("workflow-test-run").click();

    // Assert within 2 seconds that active nodes transition to Succeeded and the false branch transitions to Skipped
    await expect(page.getByTestId("node-telemetry-badge-node_trigger")).toHaveAttribute("data-status", "succeeded", { timeout: 2000 });
    await expect(page.getByTestId("node-telemetry-badge-node_if")).toHaveAttribute("data-status", "succeeded", { timeout: 2000 });
    await expect(page.getByTestId("node-telemetry-badge-node_split_true")).toHaveAttribute("data-status", "succeeded", { timeout: 2000 });
    await expect(page.getByTestId("node-telemetry-badge-node_split_true")).toContainText("Succeeded");

    // Story 9.1: the step card's status is a dot in its colour beside the word.
    await expect(page.getByTestId("node-telemetry-badge-node_split_true").locator("[data-slot=status-dot]")).toHaveAttribute("data-status", "ok");

    await expect(page.getByTestId("node-telemetry-badge-node_notify_false")).toHaveAttribute("data-status", "skipped", { timeout: 2000 });
    await expect(page.getByTestId("node-telemetry-badge-node_notify_false")).toContainText("Skipped");

    // Verify traversed edge item-count pills
    await expect(page.getByTestId("edge-item-count-e_trig_if")).toContainText("1 item");
    await expect(page.getByTestId("edge-item-count-e_if_true")).toContainText("1 item");
    await expect(page.getByTestId("edge-item-count-e_if_false")).toHaveCount(0);

    // Trigger a failing branch run (b: 0, division by zero) and assert Failed badge within 2 seconds
    await payloadInput.fill(
      JSON.stringify(
        {
          tier: "vip",
          a: 120,
          b: 0,
          workspaceId: "ws_e2e_live",
        },
        null,
        2,
      ),
    );
    await page.getByTestId("workflow-test-run").click();

    await expect(page.getByTestId("node-telemetry-badge-node_split_true")).toHaveAttribute("data-status", "failed", { timeout: 2000 });
    await expect(page.getByTestId("node-telemetry-badge-node_split_true")).toContainText("Failed");
    await expect(page.getByTestId("node-telemetry-error-node_split_true")).toContainText("division by zero");
  });
});
