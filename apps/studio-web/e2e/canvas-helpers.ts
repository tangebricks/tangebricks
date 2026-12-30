// Story 9.6: building a workflow on the canvas the way a builder does. The trigger comes from 'Choose a trigger' (an
// empty workflow's card, story 9.5); every other step is added at the '+' under an output, with the step picker, and
// arrives connected to that output. There is no palette and no drag-and-drop.
import { expect } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

/**
 * Steps go down the canvas as they are added, so an earlier one can sit past the canvas's edge: fit the workflow to
 * the canvas (the toolbar's Fit View) when `target` is not mostly in view.
 */
export async function bringIntoView(page: Page, target: Locator) {
  const inView = await target.evaluate(
    (el) =>
      new Promise<boolean>((resolve) => {
        const observer = new IntersectionObserver(([entry]) => {
          observer.disconnect();
          resolve((entry?.intersectionRatio ?? 0) > 0.9);
        });
        observer.observe(el);
      }),
  );
  if (!inView) await page.getByTestId("workflow-fit-button").click();
}

/**
 * Story 13.3: a workflow named `name`, as one add_workflow revision by the signed-in person, opened on the canvas. The
 * page's only New workflow makes "Workflow N"; specs that need a named workflow (and its `wf-<name>` id, as the removed
 * legacy form made it) add it through the API instead. Returns the id.
 */
export async function newWorkflow(page: Page, name: string): Promise<string> {
  const project = (await page.getByTestId("project-switcher").getAttribute("data-project")) ?? "";
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const id = `wf-${slug || "flow"}`;
  const workflow = { id, name, trigger: { kind: "manual" }, nodes: [], edges: [] };
  const res = await page.request.post(`/api/projects/${project}/ops`, {
    data: { summary: `Create workflow ${name}`, ops: [{ opId: `add-wf-${id}-${Date.now()}`, type: "add_workflow", workflow }] },
  });
  expect(res.ok(), await res.text()).toBe(true);
  await page.goto(`/p/${project}/workflows/${id}`);
  await expect(page.getByTestId("workflow-switcher")).toHaveAttribute("data-current", id, { timeout: 15_000 });
  return id;
}

/**
 * Waits until no change is saving. The server announces a revision to every open page before it answers the save itself,
 * so the new revision, step or workflow can show while the save is still open; until then the canvas refuses the next
 * change ("Another change is still saving.").
 */
export async function changesSaved(page: Page) {
  await expect(page.getByTestId("workflow-save-state")).toHaveAttribute("data-state", "saved");
}

/** Picks the trigger on an empty workflow's 'Choose a trigger' card; an event names its brick event (its step type). */
export async function chooseTrigger(page: Page, kind: "manual" | "webhook" | "schedule" | "queue" | "event", event?: string) {
  const card = page.getByTestId("choose-a-trigger");
  await expect(card).toBeVisible();
  await changesSaved(page);
  await card.getByTestId(`trigger-chooser-kind-${kind}`).click();
  if (kind === "event") await card.getByTestId(`trigger-chooser-choice-${event}`).click();
  await expect(page.getByTestId("canvas-node-trigger")).toBeVisible();
}

/**
 * Adds a step of `type` after step `after`, on its `output` (default `out`; `true` is an If's yes): opens the '+',
 * searches (`search`, else the words of its type), and picks the row. With `id` (`node-<type>-<n>`, n the workflow's
 * step count after the add), it waits for that step's card.
 */
export async function addStep(page: Page, after: string, type: string, options: { output?: string; search?: string; id?: string } = {}) {
  const output = options.output ?? "out";
  const plus = page.getByTestId(`step-add-${after}-${output}`);
  await bringIntoView(page, plus);
  await plus.click();
  const picker = page.getByTestId("step-picker");
  await expect(picker).toBeVisible();
  await picker.getByTestId("step-picker-search").fill(options.search ?? type.replace(/^core\./, "").replace(/[_.]/g, " "));
  await changesSaved(page);
  await picker.getByTestId(`step-picker-item-${type}`).click();
  await expect(picker).toHaveCount(0);
  if (options.id) await expect(page.getByTestId(`canvas-node-${options.id}`)).toBeVisible();
}

/** Story 9.9: opens the header's More (⋯) and returns its menu. */
export async function openMore(page: Page): Promise<Locator> {
  await page.getByTestId("workflow-more-button").click({ timeout: 10_000 });
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  return menu;
}

/** Story 9.9: chooses an item of the header's More (`more-autolayout`, `more-copy`, `more-paste`, ...). */
export async function chooseMore(page: Page, item: string) {
  const menu = await openMore(page);
  await menu.getByTestId(item).click({ timeout: 10_000 });
  await expect(menu).toHaveCount(0);
}
