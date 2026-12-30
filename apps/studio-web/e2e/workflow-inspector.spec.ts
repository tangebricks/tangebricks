// Story 9.3: the step Inspector on the canvas. An If step's settings take a pill from earlier steps, a choice and a
// value; Save is one revision and Discard none; closing with edits asks "Discard changes?"; a change from another tab
// to the same step shows the conflict card, and Use latest takes it. Axe and the tells check run on the Inspector's
// Settings tab and on the conflict card.
import AxeBuilder from "@axe-core/playwright";
import { expect, studioTest } from "./studio-test.ts";
import type { Page } from "@playwright/test";
import { addStep, chooseTrigger, newWorkflow } from "./canvas-helpers.ts";
import { chooseSetting, fillSetting, insertPill, inspector, pills, saveStep, savedSettings, selectStep, setting } from "./inspector-helpers.ts";
import { currentProject, newProject } from "./shell-helpers.ts";
import { measureTells } from "./tells.ts";

const test = studioTest();

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByTestId("auth-email-input").fill("alice@example.com");
  await page.getByTestId("auth-password-input").fill("password12345");
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
}

async function revision(page: Page): Promise<number> {
  const value = (await page.getByTestId("env-chip").getAttribute("data-current-revision")) ?? "r0";
  return Number(value.slice(1));
}

async function checkA11yAndTells(page: Page, scope: string) {
  const axe = await new AxeBuilder({ page }).include(scope).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id)).toEqual([]);
  expect(await measureTells(page, scope)).toEqual([]);
}

test.describe("Step Inspector (story 9.3)", () => {
  test("edits an If step with a pill from earlier steps, saves one revision, guards unsaved edits, and shows the conflict card", async ({ page, context }) => {
    await signIn(page);
    await newProject(page);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r0");
    const project = await currentProject(page);

    await page.getByTestId("sidebar-item-workflows").click();
    await newWorkflow(page, "Low balance");
    await expect(page.getByTestId("workflow-switcher")).toHaveAttribute("data-current", "wf-low-balance");
    await chooseTrigger(page, "webhook");
    await addStep(page, "trigger", "core.if", { search: "if", id: "node-if-2" });

    // The If step's settings: a pill from the webhook, "is less than", 50.
    await selectStep(page, "node-if-2");
    await expect(page.getByTestId("inspector-node-incoming")).not.toHaveText("None");
    await insertPill(page, "field", "trigger", "body");
    await expect(pills(page, "field")).toHaveCount(1);
    await expect(pills(page, "field").first()).toHaveAttribute("data-raw", "{{steps.trigger.output.body}}");
    await chooseSetting(page, "operator", "is less than");
    await fillSetting(page, "value", "50");
    await expect(inspector(page).getByRole("status").filter({ hasText: "unsaved" })).toHaveText("3 unsaved fields");

    // Axe and the tells check on the Inspector's Settings tab, with the footer showing.
    await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
    await checkA11yAndTells(page, "[data-slot=inspector]");

    // Save is exactly one revision.
    const before = await revision(page);
    await saveStep(page);
    expect(await revision(page)).toBe(before + 1);
    await expect.poll(() => savedSettings(page)).toMatchObject({ field: "{{steps.trigger.output.body}}", operator: "lt", value: "50" });

    // Discard makes none; closing with edits asks first, and Keep editing keeps them.
    await fillSetting(page, "value", "60");
    await inspector(page).getByRole("button", { name: "Discard", exact: true }).click();
    await expect(setting(page, "value").locator("[data-slot=expression-editor]")).toHaveText("50");
    await fillSetting(page, "value", "60");
    await inspector(page).getByRole("button", { name: "Close the inspector" }).click();
    const leave = page.getByRole("dialog", { name: "Discard changes?" });
    await expect(leave).toBeVisible();
    await leave.getByRole("button", { name: "Keep editing" }).click();
    await expect(setting(page, "value").locator("[data-slot=expression-editor]")).toHaveText("60");
    await inspector(page).getByRole("button", { name: "Close the inspector" }).click();
    await page.getByRole("dialog", { name: "Discard changes?" }).getByRole("button", { name: "Discard changes" }).click();
    await expect(page.getByTestId("step-inspector")).toHaveCount(0);
    expect(await revision(page)).toBe(before + 1);

    // Another tab changes the same step while this one has edits: the conflict card.
    await selectStep(page, "node-if-2");
    await fillSetting(page, "value", "60");
    const other = await context.newPage();
    await other.goto(`/p/${project}/workflows/wf-low-balance?step=node-if-2`);
    await expect(other.getByTestId("step-inspector")).toHaveAttribute("data-step", "node-if-2", { timeout: 15_000 });
    await fillSetting(other, "value", "70");
    await saveStep(other);
    await other.close();

    const card = page.locator("[data-slot=conflict-card]");
    // The live update shows it; without one, Save on the stale base does.
    try {
      await expect(card).toBeVisible({ timeout: 5_000 });
    } catch {
      await inspector(page).getByRole("button", { name: "Save", exact: true }).click();
      await expect(card).toBeVisible();
    }
    await expect(card).toContainText("changed this step while you were editing it");
    await expect(card.locator("[data-slot=conflict-row]").filter({ hasText: "Value" })).toContainText("60");
    await expect(card.locator("[data-slot=conflict-row]").filter({ hasText: "Value" })).toContainText("70");
    await checkA11yAndTells(page, "[data-slot=conflict-card]");

    await card.getByRole("button", { name: "Use latest" }).click();
    await expect(card).toHaveCount(0);
    await expect(setting(page, "value").locator("[data-slot=expression-editor]")).toHaveText("70");
    await expect(inspector(page).getByRole("button", { name: "Save", exact: true })).toHaveCount(0);

    // Leaving the page with edits (a sidebar link) asks first; Keep editing stays, Discard changes goes on.
    await fillSetting(page, "value", "90");
    await page.getByTestId("sidebar-item-overview").click();
    const leavePage = page.getByRole("dialog", { name: "Discard changes?" });
    await expect(leavePage).toBeVisible();
    await leavePage.getByRole("button", { name: "Keep editing" }).click();
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/p/${project}/workflows/wf-low-balance`);
    await expect(setting(page, "value").locator("[data-slot=expression-editor]")).toHaveText("90");
    await page.getByTestId("sidebar-item-overview").click();
    await page.getByRole("dialog", { name: "Discard changes?" }).getByRole("button", { name: "Discard changes" }).click();
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/p/${project}/overview`);
  });

  // Opening "Data from earlier steps" moves focus into it on the next animation frame. On a slow page a person sees it and
  // presses Esc before that frame, with focus still on its button in the inspector. The test holds the page's animation
  // frames so that this order happens every time.
  test("story 14.28: Esc pressed before focus has moved into Data from earlier steps closes only that, and the step's settings stay", async ({ page }) => {
    await page.addInitScript(() => {
      const request = window.requestAnimationFrame.bind(window);
      const cancel = window.cancelAnimationFrame.bind(window);
      const held = new Map<number, FrameRequestCallback>();
      let holding = false;
      // Far above the browser's own ids, and never -1: Floating UI cancels -1 for "no frame".
      let next = 1_000_000_000;
      window.requestAnimationFrame = (callback) => {
        if (!holding) return request(callback);
        held.set(next, callback);
        return next++;
      };
      window.cancelAnimationFrame = (id) => {
        if (!held.delete(id)) cancel(id);
      };
      (window as unknown as { __holdFrames: (hold: boolean) => void }).__holdFrames = (hold) => {
        holding = hold;
        if (hold) return;
        for (const callback of held.values()) request(callback);
        held.clear();
      };
    });
    const holdFrames = (hold: boolean) => page.evaluate((h) => (window as unknown as { __holdFrames: (hold: boolean) => void }).__holdFrames(h), hold);

    await signIn(page);
    await newProject(page);
    await page.getByTestId("sidebar-item-workflows").click();
    await newWorkflow(page, "Low balance");
    await chooseTrigger(page, "webhook");
    await addStep(page, "trigger", "core.if", { search: "if", id: "node-if-2" });
    await selectStep(page, "node-if-2");
    // An edit in progress: closing the settings would ask to discard it.
    await fillSetting(page, "value", "50");

    const open = setting(page, "field").getByRole("button", { name: "Data from earlier steps" });
    const tree = page.getByRole("tree", { name: "Upstream fields" });
    await holdFrames(true);
    await open.click();
    await expect(tree).toBeVisible();
    await expect(open).toBeFocused();
    await page.keyboard.press("Escape");
    await holdFrames(false);
    await expect(tree).toHaveCount(0);
    await expect(page.getByRole("dialog", { name: "Discard changes?" })).toHaveCount(0);
    await expect(page.getByTestId("step-inspector")).toHaveAttribute("data-step", "node-if-2");
    await expect(open).toBeFocused();

    // It opens again and takes a pill; the edit is still there. The next Esc, with nothing open, is the inspector's.
    await insertPill(page, "field", "trigger", "body");
    await expect(pills(page, "field")).toHaveCount(1);
    await expect(setting(page, "value").locator("[data-slot=expression-editor]")).toHaveText("50");
    await open.focus();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Discard changes?" })).toBeVisible();
  });
});
