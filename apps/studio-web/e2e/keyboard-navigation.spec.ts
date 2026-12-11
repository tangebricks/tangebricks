import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

async function signInViaKeyboard(page: Page) {
  await page.goto("/");
  const authScreen = page.getByTestId("auth-screen");
  const shell = page.getByTestId("studio-shell");
  await expect(authScreen.or(shell)).toBeVisible({ timeout: 15_000 });

  if (await authScreen.isVisible()) {
    const emailInput = page.getByTestId("auth-email-input");
    await emailInput.focus();
    await page.keyboard.type("alice@example.com");
    await page.keyboard.press("Tab");
    await page.keyboard.type("password12345");
    await page.keyboard.press("Enter");
  }

  await expect(shell).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("overview-contents")).toBeVisible({
    timeout: 15_000,
  });
}

test.describe("Story 8.3 — Full Keyboard-Only Navigation & Canvas Flow", () => {
  test("AC 2 & AC 3: completes Command Palette focus trap, node creation, 'Connect to...' port wiring, Arrow traversal, Inspector Test Step, Alt+O Outline View, and Delete + Undo without mouse clicks", async ({
    page,
  }) => {
    await signInViaKeyboard(page);

    // 1. Focus trigger element, open Command Palette (Ctrl+K), verify Tab focus trap, and Escape restores focus
    const overviewTab = page.getByTestId("sidebar-item-overview");
    await overviewTab.focus();
    await expect(overviewTab).toBeFocused();

    await page.keyboard.press("Control+k");
    // Story 7.7: the palette is the ui/ command palette (story 7.6), a dialog with a search box
    const cmdModal = page.getByRole("dialog", { name: "Command palette" });
    const cmdInput = cmdModal.getByRole("combobox");
    const focusInPalette = () => cmdModal.evaluate((el) => el.contains(document.activeElement));
    await expect(cmdModal).toBeVisible();
    await expect(cmdInput).toBeFocused();

    // Tab traps focus inside the palette
    await page.keyboard.press("Tab");
    await expect.poll(focusInPalette).toBe(true);
    await page.keyboard.press("Shift+Tab");
    await expect.poll(focusInPalette).toBe(true);

    // Escape closes modal and restores focus to trigger element
    await page.keyboard.press("Escape");
    await expect(cmdModal).toBeHidden();
    await expect(overviewTab).toBeFocused();

    // Create a dedicated empty project via keyboard so shared seeded projects remain untouched
    // (story 7.7: "New project" is in the project switcher's menu)
    const projectSwitcher = page.getByTestId("project-switcher");
    await projectSwitcher.focus();
    await page.keyboard.press("Enter");
    const newProjectBtn = page.getByTestId("new-project-button");
    await newProjectBtn.focus();
    await expect(newProjectBtn).toBeFocused();
    await page.keyboard.press("Enter");
    // Story 13.2: the name step, by keyboard: the name field has focus, Enter creates the project.
    const nameInput = page.getByTestId("new-project-name-input");
    await expect(nameInput).toBeFocused();
    await page.keyboard.type(`kbd-${Date.now()}`);
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r0");

    // 2. Re-open Command Palette (Ctrl+K) and navigate to Workflows view via keyboard
    await page.keyboard.press("Control+k");
    await expect(cmdInput).toBeFocused();
    await page.keyboard.type("Workflows");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("view-workflows")).toBeVisible();

    // 3. Create a dedicated workflow for the keyboard-only canvas flow
    const newWfBtn = page.getByTestId("new-workflow-button");
    await newWfBtn.focus();
    await page.keyboard.press("Enter");

    const wfNameInput = page.getByTestId("new-workflow-name-input");
    await wfNameInput.focus();
    await page.keyboard.press("Control+a");
    await page.keyboard.type("Keyboard Only Flow");
    await page.keyboard.press("Tab");
    await expect(page.getByTestId("create-workflow-confirm")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(wfNameInput).toBeHidden();

    // 4. Story 9.6: pick the trigger on the 'Choose a trigger' card with Enter
    const webhookKind = page.getByTestId("trigger-chooser-kind-webhook");
    await webhookKind.focus();
    await page.keyboard.press("Enter");

    const triggerNode = page.getByTestId("canvas-node-trigger");
    await expect(triggerNode).toBeVisible();

    // 5. Add an Action node ("core.http_request") at the trigger's '+': Tab to it, Enter opens the step picker, type and
    // Enter adds it, connected to the trigger
    await triggerNode.focus();
    await page.keyboard.press("Tab");
    await expect(page.getByTestId("step-add-trigger-out")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("step-picker-search")).toBeFocused();
    await page.keyboard.type("http request");
    await page.keyboard.press("Enter");

    const actionNode = page.getByTestId("canvas-node-node-http-request-2");
    await expect(actionNode).toBeVisible();
    await expect(actionNode).toBeFocused();

    // And a pass-through step after it, the same way (the step just added has focus, so Tab reaches its '+')
    await page.keyboard.press("Tab");
    await expect(page.getByTestId("step-add-node-http-request-2-out")).toBeFocused();
    await page.keyboard.press("Enter");
    await page.keyboard.type("no-op pass");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("canvas-node-node-noop-3")).toBeFocused();

    // 6. Focus Trigger node on canvas, press 'C' to open "Connect to..." port menu
    await triggerNode.focus();
    await expect(triggerNode).toBeFocused();
    await page.keyboard.press("c");

    const connectMenu = page.getByTestId("keyboard-connect-to-menu");
    await expect(connectMenu).toBeVisible();

    // Verify the option that can't take this wire is disabled and says why: the HTTP step's input already has the
    // trigger's wire (the '+' added it)
    const incompatibleOption = page.getByTestId("connect-to-option-node-http-request-2-in");
    await expect(incompatibleOption).toBeDisabled();
    await expect(incompatibleOption).toHaveAttribute("aria-disabled", "true");
    await expect(page.getByTestId("connect-to-incompatible-reason-node-http-request-2-in")).toContainText(/is already connected/i);

    // The HTTP step's input is already wired to the trigger; the pass-through step's input is the compatible option,
    // focused; press Enter to wire the edge
    const compatibleOption = page.getByTestId("connect-to-option-node-noop-3-in");
    await expect(compatibleOption).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(connectMenu).toBeHidden();

    // Verify aria-live polite announcement of connection
    await expect(page.getByTestId("studio-aria-live-region")).toContainText(/Connected .* to/i);

    // 7. Traverse connected nodes on canvas using ArrowRight and ArrowLeft
    await triggerNode.focus();
    await page.keyboard.press("ArrowRight");
    await expect(actionNode).toBeFocused();

    await page.keyboard.press("ArrowLeft");
    await expect(triggerNode).toBeFocused();

    await page.keyboard.press("ArrowRight");
    await expect(actionNode).toBeFocused();

    // 8. Press Enter on Action node to move focus into the Inspector, edit its URL, Save, switch to Test, and run Test Step
    await page.keyboard.press("Enter");
    const stepInspector = page.locator("[data-slot=inspector]");
    await expect(stepInspector).toBeFocused();

    // Edit the URL setting
    const urlInput = page.getByTestId("step-inspector").locator('[data-setting="url"] [data-slot="expression-editor"]');
    await urlInput.focus();
    await page.keyboard.press("Control+a");
    await page.keyboard.type("https://api.example.com/v1/charge");
    const saveNodeBtn = stepInspector.getByRole("button", { name: "Save", exact: true });
    await saveNodeBtn.focus();
    await page.keyboard.press("Enter");
    await expect(saveNodeBtn).toHaveCount(0);

    // Switch to the Test tab via ArrowRight on the tab list
    const settingsTab = stepInspector.getByRole("tab", { name: "Settings" });
    await settingsTab.focus();
    await page.keyboard.press("ArrowRight");
    const testTab = stepInspector.getByRole("tab", { name: "Test" });
    await expect(testTab).toBeFocused();
    await expect(testTab).toHaveAttribute("aria-selected", "true");

    // Run Test Step via Enter on run-test-step-button; the result (story 9.7) shows its status and keeps focus on the button
    const runTestBtn = page.getByTestId("run-test-step-button");
    await runTestBtn.focus();
    await page.keyboard.press("Enter");

    const result = page.getByTestId("test-step-result-container");
    await expect(result).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("test-step-status-badge")).toHaveAttribute("data-status", /succeeded|failed/);
    await expect(runTestBtn).toBeFocused();
    // The result is reached by keyboard: Tab from the button lands in it (its own tab stop or its view switch).
    let inResult = false;
    for (let i = 0; i < 15 && !inResult; i++) {
      await page.keyboard.press("Tab");
      inResult = await result.evaluate((el) => el.contains(document.activeElement));
    }
    expect(inResult).toBe(true);

    // 9. Toggle Accessible Outline View via Alt+O, navigate steps, and press Enter to focus Inspector
    await page.keyboard.press("Alt+o");
    const outlineRegion = page.getByTestId("workflow-outline-region");
    await expect(outlineRegion).toBeVisible();

    const outlineStep1 = page.getByTestId("workflow-outline-step-trigger");
    const outlineStep2 = page.getByTestId("workflow-outline-step-node-http-request-2");
    await outlineStep1.focus();
    await expect(outlineStep1).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(outlineStep2).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("step-inspector")).toHaveAttribute("data-step", "node-http-request-2");

    // Toggle Outline View off via Alt+O
    await page.keyboard.press("Alt+o");
    await expect(outlineRegion).toBeHidden();

    // 10. Focus Action node on canvas, press Delete to remove it, and press Ctrl+Z to undo
    await actionNode.focus();
    await page.keyboard.press("Delete");
    await expect(page.getByTestId("canvas-undo-toast")).toBeVisible();
    await expect(actionNode).toBeHidden();

    await page.keyboard.press("Control+z");
    await expect(actionNode).toBeVisible({ timeout: 10_000 });
  });
});
