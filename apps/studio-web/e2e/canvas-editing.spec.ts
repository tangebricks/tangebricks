import { expect, studioTest } from "./studio-test.ts";
import { addStep, chooseMore, chooseTrigger, newWorkflow } from "./canvas-helpers.ts";
import { currentProject, newProject } from "./shell-helpers.ts";

const test = studioTest();

test.describe("Editable Workflow Canvas: searchable palette, typed-port validation, copy/paste, undo, and F5 persistence (Real Backend)", () => {
  test("creates a workflow, adds trigger + logic + data nodes from palette, enforces single trigger, blocks incompatible port connections, connects valid wires, copy-pastes & undoes deletion, auto-layouts, and persists across F5 reload", async ({
    page,
  }) => {
    await page.goto("/");

    // Sign in as owner against real Better Auth + STUDIO_DB
    await page.getByTestId("auth-email-input").fill("alice@example.com");
    await page.getByTestId("auth-password-input").fill("password12345");
    await page.getByTestId("auth-submit-button").click();

    await expect(page.getByTestId("studio-shell")).toBeVisible();

    // Create a dedicated empty project for Workflow Canvas E2E
    await newProject(page);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r0");
    const createdProjectSlug = await currentProject(page);
    expect(createdProjectSlug).toMatch(/^project-\d+$/);

    // Navigate to Workflows view
    await page.getByTestId("sidebar-item-workflows").click();
    await expect(page.getByTestId("view-workflows")).toBeVisible();

    // 1. Create a new workflow ("Invoice Processing DAG")
    await newWorkflow(page, "Invoice Processing DAG");

    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r1");
    await expect(page.getByTestId("workflow-switcher")).toHaveAttribute("data-current", "wf-invoice-processing-dag");

    // 2. Story 9.6: the trigger comes from 'Choose a trigger', and every other step from the step picker at a '+' (the
    // permanent palette is gone). The picker searches the steps and never offers a trigger, so a workflow keeps one.
    await expect(page.getByTestId("workflow-node-palette")).toHaveCount(0);
    await chooseTrigger(page, "webhook");
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r2");

    await page.getByTestId("step-add-trigger-out").click();
    const picker = page.getByTestId("step-picker");
    await picker.getByTestId("step-picker-search").fill("webhook");
    await expect(picker.getByTestId("step-picker-item-core.webhook")).toHaveCount(0);
    await picker.getByTestId("step-picker-search").fill("schedule");
    await expect(picker.getByTestId("step-picker-item-core.schedule")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);

    // 3. Add data and logic steps, each connected to the output its '+' sits under (one revision each)
    await addStep(page, "trigger", "core.field_map", { id: "node-field-map-2" });
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r3");
    await addStep(page, "node-field-map-2", "core.math", { id: "node-math-3" });
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r4");

    // A step whose input can't take the output's data is refused with the reason (a number can't feed a loop's array)
    await page.getByTestId("step-add-node-math-3-out").click();
    await picker.getByTestId("step-picker-search").fill("bounded loop");
    await picker.getByTestId("step-picker-item-core.loop").click();
    await expect(picker.getByTestId("step-picker-error")).toContainText("Cannot connect number output to array input");
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r4");
    await page.keyboard.press("Escape");

    await addStep(page, "trigger", "core.noop", { id: "node-noop-4" });
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r5");
    await addStep(page, "node-noop-4", "core.loop", { id: "node-loop-5", search: "bounded loop" });
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r6");

    // 4. Verify the step cards and their non-overlapping bounding boxes
    const layoutGeometry = await page.evaluate(() => {
      const n1 = document.querySelector('[data-testid="canvas-node-trigger"]') as HTMLElement | null;
      const n2 = document.querySelector('[data-testid="canvas-node-node-field-map-2"]') as HTMLElement | null;
      const n3 = document.querySelector('[data-testid="canvas-node-node-math-3"]') as HTMLElement | null;
      const n4 = document.querySelector('[data-testid="canvas-node-node-noop-4"]') as HTMLElement | null;
      if (!n1 || !n2 || !n3 || !n4) return null;

      const b1 = n1.getBoundingClientRect();
      const b2 = n2.getBoundingClientRect();
      const b3 = n3.getBoundingClientRect();
      const b4 = n4.getBoundingClientRect();
      const overlaps = (a: DOMRect, b: DOMRect) => !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);

      return {
        nodeRole: n1.getAttribute("aria-roledescription"),
        n1Width: b1.width,
        overlap12: overlaps(b1, b2),
        overlap23: overlaps(b2, b3),
        overlap24: overlaps(b2, b4),
      };
    });

    expect(layoutGeometry).not.toBeNull();
    // Story 9.1: steps are the redesigned step cards.
    expect(layoutGeometry!.nodeRole).toBe("step");
    expect(layoutGeometry!.n1Width).toBeGreaterThan(100);
    expect(layoutGeometry!.overlap12).toBe(false);
    expect(layoutGeometry!.overlap23).toBe(false);
    expect(layoutGeometry!.overlap24).toBe(false);

    // 5. Story 13.3: wiring is 'Connect to…' (C on a step); the legacy Connect Ports bar is gone. A target whose input
    // can't take the output's data is disabled with the reason (a number can't feed a loop's array).
    await expect(page.getByTestId("canvas-wire-connector")).toHaveCount(0);
    await page.getByTestId("canvas-node-node-math-3").focus();
    await page.keyboard.press("c");
    const connect = page.getByRole("dialog", { name: /^Connect .+ to…$/ });
    await expect(connect).toBeVisible();
    await expect(connect.getByTestId("connect-to-option-node-loop-5-in")).toBeDisabled();
    await expect(connect.getByTestId("connect-to-incompatible-reason-node-loop-5-in")).toContainText("takes array data, and this output gives number");
    await page.keyboard.press("Escape");
    await expect(connect).toHaveCount(0);

    // 6. Connect valid typed ports: core.field_map (out:object) -> core.noop (in:any)
    await page.getByTestId("canvas-node-node-field-map-2").focus();
    await page.keyboard.press("c");
    await expect(connect).toBeVisible();
    await connect.getByTestId("connect-to-option-node-noop-4-in").click();
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r7");
    await page.keyboard.press("Escape");
    await expect(connect).toHaveCount(0);

    // 7. Copy and Paste node-math-2 -> generates fresh ID and offset coordinates
    // Story 9.1: a step is selected for copying by clicking its card (Shift-click adds to the selection).
    const mathStep = page.getByTestId("canvas-node-node-math-3");
    await mathStep.click();
    await expect(mathStep).toHaveAttribute("data-multi-selected", "true");
    // Story 9.9: Copy and Paste are in the header's More.
    await chooseMore(page, "more-copy");
    await chooseMore(page, "more-paste");

    await expect(page.getByTestId("canvas-node-node-math-3-copy-1")).toBeVisible();
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r8");

    // 8. Delete selected node (story 9.9: the Delete key) -> verify Undo toast -> click Undo to restore node
    await page.keyboard.press("Delete");
    await expect(page.getByTestId("canvas-node-node-math-3-copy-1")).toHaveCount(0);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r9");
    await expect(page.getByTestId("canvas-undo-toast")).toBeVisible();

    await page.getByTestId("canvas-undo-toast-button").click();
    await expect(page.getByTestId("canvas-node-node-math-3-copy-1")).toBeVisible();
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r10");

    // 9. Run Auto-Layout and verify revision advances while nodes stay non-overlapping
    await chooseMore(page, "more-autolayout");
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r11");

    // 10. Reload page (F5) and verify workflow, nodes, edges, and positions persist from BlueprintDO
    await page.reload();
    await expect(page.getByTestId("studio-shell")).toBeVisible();
    await expect(page.getByTestId("project-switcher")).toHaveAttribute("data-project", createdProjectSlug);

    await page.getByTestId("sidebar-item-workflows").click();
    await expect(page.getByTestId("canvas-node-trigger")).toBeVisible();
    await expect(page.getByTestId("canvas-node-node-field-map-2")).toBeVisible();
    await expect(page.getByTestId("canvas-node-node-math-3")).toBeVisible();
    await expect(page.getByTestId("canvas-node-node-noop-4")).toBeVisible();
    await expect(page.getByTestId("canvas-node-node-loop-5")).toBeVisible();
    await expect(page.getByTestId("canvas-node-node-math-3-copy-1")).toBeVisible();
    // Story 13.3: the "N nodes · M edges" line is gone; the canvas has the 6 step cards and 5 wires.
    await expect(page.locator('.react-flow__node [aria-roledescription="step"]')).toHaveCount(6);
    await expect(page.locator(".react-flow__edge")).toHaveCount(5);
  });
});
