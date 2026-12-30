import { expect, studioTest } from "./studio-test.ts";
import { addStep, chooseTrigger, newWorkflow } from "./canvas-helpers.ts";
import { fillSetting, insertPill, inspector, pills, saveStep, savedSettings, selectStep, setting } from "./inspector-helpers.ts";
import { newProject } from "./shell-helpers.ts";

const test = studioTest();

test.describe("Data-Pill Expression Mode Validation & Dynamic Placeholder Ports (Real Backend)", () => {
  test("exposes ph-* template placeholder ports, validates raw step expressions against upstream ancestors, and removes pill chips", async ({ page }) => {
    await page.goto("/");

    await page.getByTestId("auth-email-input").fill("alice@example.com");
    await page.getByTestId("auth-password-input").fill("password12345");
    await page.getByTestId("auth-submit-button").click();

    await expect(page.getByTestId("studio-shell")).toBeVisible();

    await newProject(page);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r0");

    await page.getByTestId("sidebar-item-workflows").click();
    await expect(page.getByTestId("view-workflows")).toBeVisible();

    await newWorkflow(page, "Template Pill Validation Flow");

    // Story 9.6: the webhook trigger from 'Choose a trigger', then the template step at its '+' (connected to it)
    await chooseTrigger(page, "webhook");
    await addStep(page, "trigger", "core.format_template", { id: "node-format-template-2" });

    // Select format_template and verify dynamic ph-* placeholder port when typing a placeholder
    await selectStep(page, "node-format-template-2");
    await fillSetting(page, "template", "Hello {{customer_name}}");
    await expect(page.getByTestId("dynamic-port-in-ph-customer_name")).toHaveText("customer_name: string");

    // Pick `body` (the webhook's request body; story 9.13: the trigger's own output, not its port) from `trigger` through "Data from earlier steps"
    await insertPill(page, "to", "trigger", "body");
    await expect(pills(page, "to")).toHaveCount(1);

    // "Edit as text" shows the raw expression, and an unknown step is flagged
    await setting(page, "to").getByRole("button", { name: "Edit as text" }).click();
    const rawInput = setting(page, "to").locator("input");
    await rawInput.fill("{{steps.unknown_step.output.email}}");
    await rawInput.blur(); // a field shows its error after blur
    await expect(setting(page, "to")).toContainText("Node 'unknown_step' is not an upstream ancestor");
    await expect(inspector(page).getByRole("button", { name: "Save", exact: true })).toBeDisabled();

    // Restore the valid pill as text and save
    await rawInput.fill("{{steps.trigger.output.body}}");
    await expect(setting(page, "to")).not.toContainText("is not an upstream ancestor");
    await saveStep(page);
    expect((await savedSettings(page)).to).toBe("{{steps.trigger.output.body}}");
  });
});
