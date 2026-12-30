import { API } from "./addresses.ts";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { addStep, chooseTrigger, newWorkflow } from "./canvas-helpers.ts";
import { fillSetting, saveStep, savedSettings, selectStep } from "./inspector-helpers.ts";
import { e2eAgentOpsWithReview, e2eProjectToken } from "./project-token.ts";
import { closeMenu, currentProject, newProject, openEnvironmentMenu, pickProject } from "./shell-helpers.ts";

const test = studioTest();

/** Story 7.7: readiness is a line in the environment chip's menu; open it, read the line, close it. */
async function expectReadiness(page: Page, text: string): Promise<void> {
  await openEnvironmentMenu(page);
  await expect(page.getByTestId("env-menu-readiness")).toContainText(text);
  await closeMenu(page);
}

test.describe("Inline Validation, Multi-Step Undo/Redo, Canvas Visual Diff & Conflict Resolution (Real Backend)", () => {
  test("validates broken pills via Issues Drawer click-to-jump, executes multi-step Undo/Redo + Ledger Undo, renders Canvas Visual Diff overlay, and resolves Human + AI same-object conflicts", async ({
    page,
    request,
  }) => {
    await page.goto("/");

    // Sign in as owner against real Better Auth + STUDIO_DB
    await page.getByTestId("auth-email-input").fill("alice@example.com");
    await page.getByTestId("auth-password-input").fill("password12345");
    await page.getByTestId("auth-submit-button").click();

    await expect(page.getByTestId("studio-shell")).toBeVisible();

    // Create a dedicated empty project
    await newProject(page);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r0");
    const projectSlug = await currentProject(page);
    expect(projectSlug).toMatch(/^project-\d+$/);

    // Enable multi-workspace brick so project has a base brick enabled
    const enableRes = await request.post(`${API}/api/projects/${encodeURIComponent(projectSlug)}/ops`, {
      headers: {
        authorization: `Bearer ${await e2eProjectToken(projectSlug)}`,
        "content-type": "application/json",
      },
      data: {
        author: { type: "human", id: "alice" },
        mode: "apply", // AD-V8: a preview-safe edit the project token may apply directly
        summary: "Enable multi-workspace brick",
        ops: [
          {
            opId: "e2e-init-brick",
            type: "enable_brick",
            brickId: "multi-workspace",
            config: {},
          },
        ],
      },
    });
    expect(enableRes.ok()).toBe(true);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r1");

    // 1. Navigate to Workflows and create a workflow with Webhook Trigger + Noop + Format Template + HTTP Request
    await page.getByTestId("sidebar-item-workflows").click();
    await expect(page.getByTestId("view-workflows")).toBeVisible();

    await newWorkflow(page, "Validation & Diff Flow");

    const trigNodeId = "trigger";
    const noopNodeId = "node-noop-2";
    const tplNodeId = "node-format-template-3";
    const httpNodeId = "node-http-request-4";

    // Story 9.6: the trigger comes from 'Choose a trigger'; each step is added at the '+' under the one before, and
    // arrives connected to it: trigNodeId -> noopNodeId -> tplNodeId -> httpNodeId
    await chooseTrigger(page, "webhook");
    await addStep(page, trigNodeId, "core.noop", { search: "no-op", id: noopNodeId });
    await addStep(page, noopNodeId, "core.format_template", { id: tplNodeId });
    await addStep(page, tplNodeId, "core.http_request", { id: httpNodeId });

    // 2. Configure Format Template node to reference upstream `noopNodeId` (`{{steps.node-noop-2.output.out}}`) and save
    await selectStep(page, tplNodeId);
    await fillSetting(page, "template", `Hello {{steps.${noopNodeId}.output.out}}`);
    await saveStep(page);

    // Delete `noopNodeId` and wire `trigNodeId -> tplNodeId` so `tplNodeId` now has a broken pill reference to deleted `noopNodeId`
    // Story 9.9: Delete Selected is the Delete key.
    await page.getByTestId(`canvas-node-${noopNodeId}`).click();
    await page.keyboard.press("Delete");
    await expect(page.getByTestId(`canvas-node-${noopNodeId}`)).toHaveCount(0);

    // Story 13.3: wired with 'Connect to…' (C on the trigger), the legacy Connect Ports bar being gone.
    await page.getByTestId(`canvas-node-${trigNodeId}`).focus();
    await page.keyboard.press("c");
    const connect = page.getByRole("dialog", { name: /^Connect .+ to…$/ });
    await connect.getByTestId(`connect-to-option-${tplNodeId}-in`).click();
    // The dialog closes once the wire is made, and the wire is on the canvas.
    await expect(connect).toHaveCount(0);
    await expect(page.getByTestId(`rf__edge-e-${trigNodeId}-out-${tplNodeId}-in`)).toHaveCount(1);

    // Verify inline validation badge on canvas node + the readiness line in the environment chip's menu shows 1 issue
    await expect(page.getByTestId(`inline-issue-badge-${tplNodeId}`)).toBeVisible();
    const readinessLine = page.getByTestId("env-menu-readiness");
    await openEnvironmentMenu(page);
    await expect(readinessLine).toContainText("1 issue");
    await closeMenu(page);

    // Navigate to Overview, open the Issues Drawer from the environment chip's menu, and click the issue to jump back to
    // the offending node & field
    await page.getByTestId("sidebar-item-overview").click();
    await expect(page.getByTestId("view-overview")).toBeVisible();

    await openEnvironmentMenu(page);
    await readinessLine.click();
    const issuesDrawer = page.getByTestId("studio-issues-drawer");
    await expect(issuesDrawer).toBeVisible();
    await expect(issuesDrawer).toContainText(noopNodeId);

    // Verify computed style of the issues sheet (story 13.1: the shared Sheet, elev-4 on the DESIGN.md surfaces)
    const drawerStyle = await issuesDrawer.evaluate((el) => {
      const panel = el.closest("[data-slot=sheet]")!;
      const cs = window.getComputedStyle(panel);
      const rect = panel.getBoundingClientRect();
      return {
        bgImage: cs.backgroundImage,
        width: rect.width,
        height: rect.height,
      };
    });
    // elev-4 runs from surface-3 (#1a1c20) to surface-2 (#121417)
    expect(drawerStyle.bgImage).toContain("rgb(26, 28, 32)");
    expect(drawerStyle.bgImage).toContain("rgb(18, 20, 23)");
    expect(drawerStyle.width).toBeGreaterThan(280);
    expect(drawerStyle.height).toBeGreaterThan(80);

    await page.getByTestId("issue-jump-item-0").click();
    await expect(page.getByTestId("view-workflows")).toBeVisible();
    await expect(page.getByTestId("inspector-node-id")).toHaveText(tplNodeId);
    await expect(page.getByTestId("inspector-highlighted-field")).toHaveAttribute("data-field-key", "template");

    // Fix the broken expression in the Inspector and save -> readiness badge transitions to Ready
    await fillSetting(page, "template", "Hello clean template v1");
    await saveStep(page);
    await expectReadiness(page, "Ready");

    // 3. Undo / redo from the keyboard: Ctrl+Z, Ctrl+Y and Ctrl+Shift+Z (story 13.1: the page tools strip's buttons are gone)
    const revBeforeUndo = await page.getByTestId("env-chip").getAttribute("data-current-revision");
    await page.locator("body").click({ position: { x: 10, y: 10 } });
    await page.keyboard.press("Control+z");
    await expectReadiness(page, "1 issue");

    await page.keyboard.press("Control+y");
    await expectReadiness(page, "Ready");
    expect(await page.getByTestId("env-chip").getAttribute("data-current-revision")).not.toBe(revBeforeUndo);

    await page.keyboard.press("Control+z");
    await expectReadiness(page, "1 issue");

    await page.keyboard.press("Control+Shift+Z");
    await expectReadiness(page, "Ready");

    // 4. Visual Diff Overlay on the Workflow Canvas
    const revBeforeAiDiffText = (await page.getByTestId("env-chip").getAttribute("data-current-revision")) ?? "r10";
    const revBeforeAiDiff = Number(revBeforeAiDiffText.replace(/^r/, ""));

    // AI commits a revision that removes httpNodeId, adds node-ai-added, and updates tplNodeId
    // AD-V8: the AI's edit removes a node (destructive), so it is a proposal that Alice accepts in Studio; the accepted
    // commit is the AI's revision the canvas diffs.
    const aiDiffRes = await e2eAgentOpsWithReview(projectSlug, {
      author: { type: "agent", id: "claude-1", client: "Claude Desktop" },
      summary: "AI refactored workflow nodes",
      ops: [
        {
          opId: "ai-diff-2",
          type: "remove_node",
          workflowId: "wf-validation-diff-flow",
          nodeId: httpNodeId,
        },
        {
          opId: "ai-diff-3",
          type: "update_node",
          workflowId: "wf-validation-diff-flow",
          nodeId: tplNodeId,
          patch: {
            label: "Format Template v2",
            data: { template: "Hello AI updated template v2" },
          },
        },
        {
          opId: "ai-diff-4",
          type: "add_node",
          workflowId: "wf-validation-diff-flow",
          node: {
            id: "node-ai-added",
            type: "core.http_request",
            label: "AI Webhook Dispatch",
            data: { method: "post", timeoutMs: 5000, url: "https://ai.example.com/hook" },
          },
        },
        {
          opId: "ai-diff-5",
          type: "connect_edges",
          workflowId: "wf-validation-diff-flow",
          edges: [
            {
              id: "e-tpl-ai-added",
              source: tplNodeId,
              target: "node-ai-added",
              sourceHandle: "out",
              targetHandle: "in",
            },
          ],
        },
      ],
    });
    expect(aiDiffRes.status).toBe(200);
    const aiDiffPayload = aiDiffRes.body as { revision: number };
    const revAfterAiDiff = aiDiffPayload.revision;
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${revAfterAiDiff}`);

    // Open History, compare revAfterAiDiff with revBeforeAiDiff (story 8.7) and show the comparison on the canvas
    await page.getByTestId("sidebar-item-history").click();
    await expect(page.getByTestId("view-history")).toBeVisible();
    await page
      .getByTestId("view-history")
      .getByRole("option")
      .filter({ has: page.getByText(new RegExp(`· revision ${revAfterAiDiff}$`)) })
      .click();
    await expect(page.getByTestId("history-detail")).toHaveAttribute("data-revision", String(revAfterAiDiff));
    await page.getByTestId("view-history").getByRole("combobox", { name: "Compare with" }).click();
    await page.getByRole("option", { name: new RegExp(`^Revision ${revBeforeAiDiff}:`) }).click();
    await page.getByTestId("history-compare-on-canvas").click();

    await expect(page.getByTestId("view-workflows")).toBeVisible();
    await expect(page.getByTestId("canvas-visual-diff-banner")).toBeVisible();

    // Verify + Added, - Removed (ghosted dashed), and ~ Changed badges on canvas
    await expect(page.getByTestId("diff-badge-added-node-ai-added")).toHaveText("Added");
    await expect(page.getByTestId(`diff-badge-removed-${httpNodeId}`)).toHaveText("Removed");
    await expect(page.getByTestId(`diff-badge-changed-${tplNodeId}`)).toHaveText("Changed");

    // Click ~ Changed node to inspect the field diff in the Inspector
    await page.getByTestId(`canvas-node-${tplNodeId}`).click();
    const sideBySide = page.getByTestId("inspector-node-side-by-side-diff");
    await expect(sideBySide).toBeVisible();
    await expect(sideBySide).toContainText("Hello clean template v1");
    await expect(sideBySide).toContainText("Hello AI updated template v2");

    // Exit Visual Diff mode
    await page.getByTestId("exit-canvas-visual-diff-button").click();
    await expect(page.getByTestId("canvas-visual-diff-banner")).toHaveCount(0);

    // 5. Human + AI Same-Object Conflict Resolution Card
    // Human edits `tplNodeId` in the Inspector without saving yet (dirtyTarget)
    await selectStep(page, tplNodeId);
    await fillSetting(page, "template", "Human draft template v3");

    // Concurrently, AI commits a conflicting update to the same node (`tplNodeId`)
    const conflictRes = await request.post(`${API}/api/projects/${encodeURIComponent(projectSlug)}/ops`, {
      headers: {
        authorization: `Bearer ${await e2eProjectToken(projectSlug)}`,
        "content-type": "application/json",
      },
      data: {
        author: { type: "agent", id: "claude-1", client: "Claude Desktop" },
        summary: "AI concurrent edit to Format Template",
        mode: "apply", // AD-V8: a preview-safe edit an agent may apply directly
        ops: [
          {
            opId: "ai-conflict-1",
            type: "update_node",
            workflowId: "wf-validation-diff-flow",
            nodeId: tplNodeId,
            patch: {
              data: {
                template: "AI concurrent template v3",
              },
            },
          },
        ],
      },
    });
    expect(conflictRes.ok()).toBe(true);

    // The conflict card appears in the Inspector
    const conflictCard = page.locator("[data-slot=conflict-card]");
    await expect(conflictCard).toBeVisible();
    await expect(conflictCard).toContainText("Human draft template v3");
    await expect(conflictCard).toContainText("AI concurrent template v3");

    // Resolve via Keep mine and verify persistence across reload
    await conflictCard.getByRole("button", { name: "Keep mine" }).click();
    await expect(conflictCard).toHaveCount(0);

    await page.reload();
    await expect(page.getByTestId("studio-shell")).toBeVisible();
    await pickProject(page, projectSlug);
    await page.getByTestId("sidebar-item-workflows").click();
    await selectStep(page, tplNodeId);
    expect((await savedSettings(page)).template).toBe("Human draft template v3");
  });
});
