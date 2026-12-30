// Story 13.3 (audit P0-6): the Workflows page at 1440 without the pre-redesign parts. It has one h1 and one New
// workflow, no Connect Ports bar, no counts line and no Traversed Edges strip; find and the outline are the shared
// primitives; and a workflow opens fitted: at 100% at most, every step inside the canvas, below the floating header and
// on screen. Axe passes on the canvas and on the outline.
import AxeBuilder from "@axe-core/playwright";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { addStep, chooseTrigger, newWorkflow } from "./canvas-helpers.ts";
import { currentProject, newProject } from "./shell-helpers.ts";

const test = studioTest();

test.use({ viewport: { width: 1440, height: 900 } });

async function signIn(page: Page, email: string, password: string) {
  await page.goto("/");
  await page.getByTestId("auth-email-input").fill(email);
  await page.getByTestId("auth-password-input").fill(password);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
}

async function expectAxeClean(page: Page, label: string) {
  const results = await new AxeBuilder({ page }).include("[data-testid=workflows-page]").analyze();
  const serious = results.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(serious, `${label}: ${serious.map((v) => v.id).join(", ")}`).toEqual([]);
}

test.describe("Workflows page clean-up (story 13.3)", () => {
  test("one h1 and one New workflow, no legacy bars, find and outline on the shared primitives, opens fitted at 1440", async ({ page }) => {
    await signIn(page, "alice@example.com", "password12345");
    await newProject(page);
    const project = await currentProject(page);

    // Empty: the h1 and the empty state's New workflow, the only one.
    await page.getByTestId("sidebar-item-workflows").click();
    const workflowsPage = page.getByTestId("workflows-page");
    await expect(workflowsPage).toHaveAttribute("data-state", "empty");
    await expect(workflowsPage.getByRole("heading", { level: 1 })).toHaveText(["Workflows"]);
    await expect(workflowsPage.getByRole("button", { name: /new workflow/i })).toHaveCount(1);

    // A workflow with two steps, then opened fresh from its URL.
    const id = await newWorkflow(page, "Order Intake");
    await chooseTrigger(page, "webhook");
    await addStep(page, "trigger", "core.math", { id: "node-math-2" });
    await page.goto(`/p/${project}/workflows/${id}`);
    const canvas = page.getByTestId("workflow-reactflow-canvas");
    await expect(page.getByTestId("canvas-node-node-math-2")).toBeVisible({ timeout: 15_000 });

    await expect(workflowsPage.getByRole("heading", { level: 1 })).toHaveText(["Workflows"]);
    await expect(workflowsPage.getByRole("button", { name: /new workflow/i })).toHaveCount(0);
    await expect(page.getByTestId("new-workflow-button")).toHaveCount(0);
    await expect(page.getByTestId("canvas-wire-connector")).toHaveCount(0);
    await expect(page.getByTestId("canvas-edge-telemetry-bar")).toHaveCount(0);
    await expect(workflowsPage.locator("select")).toHaveCount(0);
    await expect(workflowsPage).not.toContainText(/Connect Ports|Traversed Edges|\d+ nodes · \d+ edges/);

    // Opened fitted: at 100% at most, every step inside the canvas, below the floating header, and on screen.
    await expect
      .poll(async () =>
        page.locator(".react-flow__viewport").evaluate((el) => {
          const m = /matrix\(([^,]+)/.exec(getComputedStyle(el).transform);
          return m ? Number(m[1]) : 1;
        }),
      )
      .toBeLessThanOrEqual(1);
    const fit = await page.evaluate(() => {
      const box = (el: Element | null) => el?.getBoundingClientRect() ?? null;
      const canvasBox = box(document.querySelector("[data-testid=workflow-reactflow-canvas]"))!;
      const header = box(document.querySelector("[data-slot=canvas-overlay]"))!;
      const cards = [...document.querySelectorAll(".react-flow__node [aria-roledescription=step]")].map((c) => c.getBoundingClientRect());
      return {
        count: cards.length,
        inside: cards.every((c) => c.left >= canvasBox.left && c.right <= canvasBox.right && c.top >= canvasBox.top && c.bottom <= canvasBox.bottom),
        belowHeader: cards.every((c) => c.top >= header.bottom),
        onScreen: cards.every((c) => c.bottom <= window.innerHeight && c.right <= window.innerWidth),
      };
    });
    expect(fit).toEqual({ count: 2, inside: true, belowHeader: true, onScreen: true });
    await expect(canvas).toBeVisible();
    await expectAxeClean(page, "canvas");

    // Find a step: ui/Input; typing a step's name selects it.
    const find = page.getByRole("searchbox", { name: "Find a step" });
    await expect(find).toHaveAttribute("data-slot", "input");
    await find.fill("math");
    await expect(page.getByTestId("canvas-node-node-math-2")).toHaveAttribute("data-selected", "true");

    // The outline: ui/list-row rows by step name; Enter opens the step's inspector.
    const toggle = page.getByRole("button", { name: "Outline" });
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    const outline = page.getByTestId("workflow-outline-region");
    await expect(outline.getByRole("heading", { name: "Steps in Order Intake" })).toBeVisible();
    const rows = outline.getByRole("option");
    await expect(rows).toHaveCount(2);
    await expect(outline).not.toContainText("node-math-2");
    await expect(rows.nth(1)).toContainText("Runs after");
    await expectAxeClean(page, "outline");
    await rows.nth(1).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("step-inspector")).toHaveAttribute("data-step", "node-math-2");
  });
});
