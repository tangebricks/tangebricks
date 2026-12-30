// Story 9.3: helpers for the canvas's step Inspector (src/pages/workflows/inspector.tsx): select a step, edit a
// setting by its key (text, a pill from earlier steps, a choice), Save, and read the saved settings back.
import { expect, type Locator, type Page } from "@playwright/test";
import { bringIntoView, changesSaved } from "./canvas-helpers.ts";

export function inspector(page: Page): Locator {
  return page.locator('[data-slot="inspector"]');
}

export async function selectStep(page: Page, nodeId: string): Promise<void> {
  const card = page.getByTestId(`canvas-node-${nodeId}`);
  await bringIntoView(page, card);
  await card.click();
  await expect(page.getByTestId("step-inspector")).toHaveAttribute("data-step", nodeId);
}

/** The wrapper around one setting, by its key (`field`, `to`, `__label__`, `entity`, ...). */
export function setting(page: Page, key: string): Locator {
  return page.getByTestId("step-inspector").locator(`[data-setting="${key}"]`);
}

export async function fillSetting(page: Page, key: string, text: string): Promise<void> {
  const box = setting(page, key);
  const editor = box.locator('[data-slot="expression-editor"]');
  if ((await editor.count()) > 0) await editor.fill(text);
  else await box.getByRole("textbox").fill(text);
}

/** Inserts `{{steps.<sourceId>.output.<field>}}` at the caret through "Data from earlier steps". */
export async function insertPill(page: Page, key: string, sourceId: string, field: string): Promise<void> {
  await setting(page, key).getByRole("button", { name: "Data from earlier steps" }).click();
  const tree = page.getByRole("tree", { name: "Upstream fields" });
  await expect(tree).toBeVisible();
  const leaf = tree.locator(`[role="treeitem"][title="steps.${sourceId}.output.${field}"]`);
  for (let i = 0; i < 10 && (await leaf.count()) === 0; i++) {
    const closed = tree.locator('[role="treeitem"][aria-expanded="false"]');
    if ((await closed.count()) === 0) break;
    await closed.first().click();
  }
  await leaf.click();
  await expect(tree).toBeHidden();
}

export function pills(page: Page, key: string): Locator {
  return setting(page, key).locator('[data-slot="expression-pill"]');
}

export async function chooseSetting(page: Page, key: string, option: string): Promise<void> {
  await setting(page, key).getByRole("combobox").click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

/** Save the pending edits and wait for the new revision and for the save itself to end. */
export async function saveStep(page: Page): Promise<void> {
  const chip = page.getByTestId("env-chip");
  const before = await chip.getAttribute("data-current-revision");
  await inspector(page).getByRole("button", { name: "Save", exact: true }).click();
  await expect(inspector(page).getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
  await expect(chip).not.toHaveAttribute("data-current-revision", before ?? "");
  await changesSaved(page);
}

/** The selected step's saved settings, from "Settings as JSON". */
export async function savedSettings(page: Page): Promise<Record<string, unknown>> {
  const text = await inspector(page).getByRole("region", { name: "Settings as JSON" }).textContent();
  return JSON.parse(text ?? "{}") as Record<string, unknown>;
}

/** Picks a saved secret for the step ("Use a saved secret"); Save binds it. */
export async function chooseSavedSecret(page: Page, handle: string): Promise<void> {
  const box = page.getByTestId("inspector-node-secret-binding");
  await box.getByRole("radio", { name: "Use a saved secret" }).check();
  await box.getByRole("combobox").click();
  await page.getByRole("option", { name: handle, exact: true }).click();
}
