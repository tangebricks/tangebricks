// Story 9.1's tracer: the workflows page on the new shell. /p/$project/workflows/$workflowId opens that workflow, the
// header's switcher moves between workflows, a step's card lights when selected and keeps ?step= across a reload, a
// rename on the card is one revision, and a viewer sees the lock instead of the rename. Axe and the tells check run on
// the parts this story built: the header and the step cards. Story 9.4: renaming the workflow from the switcher is one
// rename_workflow revision, undone with one Ctrl+Z; a viewer's Rename workflow is disabled with the reason. Story 9.5:
// a new workflow opens on 'Choose a trigger'; an event trigger comes from a brick's declared events; picking and
// changing the trigger are one revision each, and one Ctrl+Z undoes a change. Story 9.6: steps are added at the '+'
// with the step picker, from the keyboard; an off brick's step says 'Turn on first'; an app step connects inline.
// Story 9.7: the header's Test runs trigger, If and Send message with a sample payload; every dot is green, Send message
// is marked Not sent and its Test tab shows the message that would be sent as a table; a failing step says what, why and
// what to do; the popover and the Test tab pass axe and the tells check. Story 9.8: Runs replays a failed run
// read-only from the URL, and Open in Monitor reaches that run's logs. Story 9.11: an off brick's step opens the turn-on
// sheet; confirming turns the brick on and adds the step in one revision, undone by one Ctrl+Z. Story 9.13 (J2): an
// event trigger on a table, an If on its `record.status` pill, Send message with Send to and Message settings, and a
// passing Test that sends nothing; renaming the workflow with a step selected after a test run keeps the name field.
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { COMPARE_COPY } from "../src/copy/workflows.ts";
import { addStep, bringIntoView, chooseMore, chooseTrigger, openMore } from "./canvas-helpers.ts";
import { chooseSetting, fillSetting, insertPill, pills, saveStep, selectStep, setting } from "./inspector-helpers.ts";
import { e2eDeployPreviewSandbox, e2eProjectToken } from "./project-token.ts";
import { currentProject, newProject, pickProject, pickWorkflow } from "./shell-helpers.ts";
import { measureTells } from "./tells.ts";

async function signIn(page: Page, email: string, password: string) {
  await page.goto("/");
  await page.getByTestId("auth-email-input").fill(email);
  await page.getByTestId("auth-password-input").fill(password);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
}

async function revision(page: Page): Promise<number> {
  const value = (await page.getByTestId("env-chip").getAttribute("data-current-revision")) ?? "r0";
  return Number(value.slice(1));
}

async function newWorkflow(page: Page, name: string) {
  await page.getByTestId("new-workflow-button").click();
  await page.getByTestId("new-workflow-name-input").fill(name);
  await page.getByTestId("create-workflow-confirm").click();
}

test.describe("Workflows page (story 9.1)", () => {
  test("opens a workflow by URL, lights the selected step, keeps it on reload, renames in one revision, switches", async ({ page }) => {
    await signIn(page, "alice@example.com", "password12345");
    await newProject(page);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r0");
    const project = await currentProject(page);

    await page.getByTestId("sidebar-item-workflows").click();
    await expect(page.getByTestId("workflows-page")).toHaveAttribute("data-state", "empty");

    await newWorkflow(page, "Order Intake");
    await expect(page.getByTestId("workflow-switcher")).toHaveAttribute("data-current", "wf-order-intake");
    await chooseTrigger(page, "webhook");
    await addStep(page, "trigger", "core.math", { id: "node-math-2" });
    await newWorkflow(page, "Refunds");
    await expect(page.getByTestId("workflow-switcher")).toHaveAttribute("data-current", "wf-refunds");

    // A workflow's own URL opens it.
    await page.goto(`/p/${project}/workflows/wf-order-intake`);
    await expect(page.getByTestId("workflows-page")).toHaveAttribute("data-workflow", "wf-order-intake");
    await expect(page.getByTestId("workflow-switcher")).toHaveAttribute("data-current", "wf-order-intake");
    // The tag follows the trigger step (a webhook), not the record new workflows start with (manual).
    await expect(page.getByTestId("workflow-trigger-tag")).toHaveText("Webhook trigger");
    const math = page.getByTestId("canvas-node-node-math-2");
    await expect(math).toBeVisible();
    await expect(math).toHaveAttribute("aria-roledescription", "step");

    // Selecting a step lights its card and puts it in the URL; a reload keeps it.
    await math.click();
    await expect(math).toHaveAttribute("data-selected", "true");
    await expect(math.locator("[data-slot=light-pool]")).toHaveCount(1);
    await expect.poll(() => new URL(page.url()).searchParams.get("step")).toBe("node-math-2");
    await page.reload();
    await expect(page.getByTestId("canvas-node-node-math-2")).toHaveAttribute("data-selected", "true", { timeout: 15_000 });
    expect(new URL(page.url()).pathname).toBe(`/p/${project}/workflows/wf-order-intake`);

    // A rename on the card is one revision.
    const before = await revision(page);
    await page.getByTestId("canvas-node-node-math-2").locator("[data-slot=step-name]").dblclick();
    const field = page.getByRole("textbox", { name: "Step name" });
    await expect(field).toBeFocused();
    await field.fill("Total the order");
    await field.press("Enter");
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${before + 1}`);
    await expect(page.getByTestId("canvas-node-node-math-2")).toContainText("Total the order");
    await expect(page.getByTestId("workflow-save-state")).toHaveAttribute("data-state", "saved");

    // Axe and the tells check, on the header and the cards.
    await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
    const axe = await new AxeBuilder({ page })
      .include("[data-testid=workflow-bar]")
      .include("[aria-roledescription=step]")
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .analyze();
    expect(axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id)).toEqual([]);
    expect(await measureTells(page, "[data-testid=workflow-bar]")).toEqual([]);
    expect(await measureTells(page, "[data-testid=canvas-node-node-math-2]")).toEqual([]);
    expect(await measureTells(page, "[data-testid=canvas-node-trigger]")).toEqual([]);

    // The switcher moves between workflows and the URL follows.
    await pickWorkflow(page, "wf-refunds");
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/p/${project}/workflows/wf-refunds`);
    await pickWorkflow(page, "wf-order-intake");
    await expect(page.getByTestId("canvas-node-node-math-2")).toContainText("Total the order");
  });

  test("story 9.4: renames the workflow from the switcher in one revision and one Ctrl+Z undoes it", async ({ page }) => {
    await signIn(page, "alice@example.com", "password12345");
    await newProject(page);
    const project = await currentProject(page);
    await page.getByTestId("sidebar-item-workflows").click();
    await newWorkflow(page, "Order Intake");
    await expect(page.getByTestId("workflow-switcher")).toHaveAttribute("data-current", "wf-order-intake");
    await chooseTrigger(page, "webhook");

    const before = await revision(page);
    await page.getByTestId("workflow-switcher").click();
    await page.getByTestId("workflow-rename").click();
    const field = page.getByRole("textbox", { name: "Workflow name" });
    await expect(field).toBeFocused();
    await expect(field).toHaveValue("Order Intake");
    await field.fill("Paid orders");
    await field.press("Enter");

    // One revision; the id (and so the URL and the steps) stays.
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${before + 1}`);
    await expect(page.getByTestId("workflow-switcher")).toContainText("Paid orders");
    await expect(page.getByTestId("workflow-switcher")).toHaveAttribute("data-current", "wf-order-intake");
    expect(new URL(page.url()).pathname).toBe(`/p/${project}/workflows/wf-order-intake`);
    await expect(page.getByTestId("canvas-node-trigger")).toBeVisible();
    await expect(page.getByTestId("workflow-save-state")).toHaveAttribute("data-state", "saved");

    const axe = await new AxeBuilder({ page }).include("[data-testid=workflow-bar]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id)).toEqual([]);

    // One Ctrl+Z restores the old name, as one more revision; the step is still there.
    await page.keyboard.press("Control+z");
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${before + 2}`);
    await expect(page.getByTestId("workflow-switcher")).toContainText("Order Intake");
    await expect(page.getByTestId("workflow-switcher")).toHaveAttribute("data-current", "wf-order-intake");
    await expect(page.getByTestId("canvas-node-trigger")).toBeVisible();
  });

  test("story 9.5: a new workflow chooses a trigger (an event a brick declares) in one revision; a change undoes with one Ctrl+Z", async ({ page }) => {
    await signIn(page, "alice@example.com", "password12345");
    await newProject(page);
    // A brick that declares an event: dynamic-entities' Entity Record Created.
    // Story 10.9: turned on from the Bricks catalog (with the brick it needs), one revision.
    await page.getByTestId("sidebar-item-bricks").click();
    await page.getByRole("tab", { name: /^Catalog/ }).click();
    await page.getByTestId("catalog-brick-enable-dynamic-entities").click();
    await page.getByTestId("brick-enable-confirm").click();
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r1");

    await page.getByTestId("sidebar-item-workflows").click();
    await expect(page.getByTestId("workflows-page")).toHaveAttribute("data-state", "empty");
    await page.getByTestId("workflows-empty").getByRole("button", { name: "New workflow" }).click();
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r2");
    await expect(page.getByTestId("workflow-switcher")).toHaveAttribute("data-current", "wf-workflow-1");

    // 'Choose a trigger' with the five kinds, each explained in one line.
    const card = page.getByTestId("choose-a-trigger");
    await expect(card.getByRole("heading", { name: "Choose a trigger" })).toBeVisible();
    for (const kind of ["manual", "webhook", "schedule", "queue", "event"]) {
      await expect(card.getByTestId(`trigger-chooser-kind-${kind}`)).toBeVisible();
    }
    await expect(card.getByRole("list", { name: "Trigger kinds" }).getByRole("button")).toHaveCount(5);
    await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
    const cardAxe = await new AxeBuilder({ page }).include("[data-testid=choose-a-trigger]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(cardAxe.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id)).toEqual([]);
    expect(await measureTells(page, "[data-testid=choose-a-trigger]")).toEqual([]);

    // Event lists only the events the project's bricks declare; picking one is one revision.
    await card.getByTestId("trigger-chooser-kind-event").click();
    await expect(card.getByRole("list", { name: "Events" }).getByRole("button")).toHaveCount(1);
    await card.getByTestId("trigger-chooser-choice-dynamic-entities.record_created").click();
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r3");
    await expect(page.getByTestId("workflow-trigger-tag")).toHaveText("Event trigger");
    await expect(page.getByTestId("choose-a-trigger")).toHaveCount(0);
    await expect(page.getByTestId("canvas-node-trigger")).toBeVisible();

    // The tag changes the trigger (one revision), and one Ctrl+Z puts the event back (one more).
    await page.getByTestId("workflow-trigger-tag").click();
    await expect(page.getByTestId("trigger-change-kind-event")).toHaveAttribute("aria-current", "true");
    const popoverAxe = await new AxeBuilder({ page }).include("[data-slot=popover]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(popoverAxe.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id)).toEqual([]);
    await page.getByTestId("trigger-change-kind-schedule").click();
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r4");
    await expect(page.getByTestId("workflow-trigger-tag")).toHaveText("Schedule trigger");
    await expect(page.getByTestId("canvas-node-trigger")).toBeVisible();
    await expect(page.getByTestId("workflow-save-state")).toHaveAttribute("data-state", "saved");
    await page.keyboard.press("Control+z");
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r5");
    await expect(page.getByTestId("workflow-trigger-tag")).toHaveText("Event trigger");

    // New workflow also lives in the switcher, and opens on 'Choose a trigger'.
    await page.getByTestId("workflow-switcher").click();
    await page.getByTestId("workflow-new").click();
    await expect(page.getByTestId("workflow-switcher")).toHaveAttribute("data-current", "wf-workflow-2");
    await expect(page.getByTestId("choose-a-trigger")).toBeVisible();
  });

  test("story 9.6: adds an If after the trigger and a step on its yes output with the keyboard, marks an off brick's step, connects an app inline, and has no palette", async ({
    page,
  }) => {
    await signIn(page, "alice@example.com", "password12345");
    await newProject(page);
    const project = await currentProject(page);
    await page.getByTestId("sidebar-item-workflows").click();
    await page.getByTestId("workflows-empty").getByRole("button", { name: "New workflow" }).click();
    await expect(page.getByTestId("workflow-switcher")).toHaveAttribute("data-current", "wf-workflow-1");
    await chooseTrigger(page, "webhook");
    await expect(page.getByTestId("workflow-save-state")).toHaveAttribute("data-state", "saved");

    // The permanent palette and its drag-and-drop are gone.
    await expect(page.getByTestId("workflow-node-palette")).toHaveCount(0);
    await expect(page.getByTestId("toggle-palette-button")).toHaveCount(0);

    // Keyboard only: the trigger's card, Tab to its '+', Enter opens the picker with the search focused; Enter adds the
    // first match, connected to that output, as one revision, and focus lands on the new step.
    const r0 = await revision(page);
    await page.getByTestId("canvas-node-trigger").focus();
    await page.keyboard.press("Tab");
    await expect(page.getByTestId("step-add-trigger-out")).toBeFocused();
    await page.keyboard.press("Enter");
    const picker = page.getByTestId("step-picker");
    await expect(picker.getByTestId("step-picker-search")).toBeFocused();
    await expect(picker.getByTestId("step-picker-group-logic")).toBeVisible();
    await expect(picker.getByTestId("step-picker-item-core.webhook")).toHaveCount(0);
    await page.keyboard.type("if condition");
    await page.keyboard.press("Enter");
    await expect(picker).toHaveCount(0);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${r0 + 1}`);
    await expect(page.getByTestId("canvas-node-node-if-2")).toBeFocused();
    await expect(page.getByTestId("rf__edge-e-trigger-out-node-if-2-in")).toHaveCount(1);

    // Tab reaches the '+' under each of the If's outputs (result, yes, no); the step added there hangs off that branch, which keeps its label.
    await page.keyboard.press("Tab");
    await expect(page.getByTestId("step-add-node-if-2-out")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByTestId("step-add-node-if-2-true")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(picker.getByTestId("step-picker-search")).toBeFocused();
    await page.keyboard.type("format template");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${r0 + 2}`);
    await expect(page.getByTestId("canvas-node-node-format-template-3")).toBeFocused();
    await expect(page.getByTestId("rf__edge-e-node-if-2-true-node-format-template-3-in")).toHaveCount(1);
    await expect(page.getByTestId("step-output-label-node-if-2-true")).toHaveText("yes");

    // The picker passes axe and the tells check.
    await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(picker).toBeVisible();
    const axe = await new AxeBuilder({ page }).include("[data-testid=step-picker]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id)).toEqual([]);
    expect(await measureTells(page, "[data-testid=step-picker]")).toEqual([]);
    expect(await measureTells(page, "[data-testid=canvas-node-node-if-2]")).toEqual([]);

    // An app step with no connection asks for its key in the picker; Connect saves it and binds it to the new step.
    // (The tells check moved focus through the picker's controls; back to the search.)
    await picker.getByTestId("step-picker-search").focus();
    await page.keyboard.type("slack post message");
    await page.keyboard.press("Enter");
    const connect = page.getByTestId("step-picker-connect");
    await expect(connect).toContainText("Connect Slack");
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${r0 + 3}`);
    await expect(page.getByTestId("step-picker-connect-value")).toBeFocused();
    const connectAxe = await new AxeBuilder({ page }).include("[data-testid=step-picker]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(connectAxe.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id)).toEqual([]);
    await page.keyboard.type("placeholder-slack-key");
    await page.keyboard.press("Enter");
    await expect(picker).toHaveCount(0);
    const slackId = "node-int-slack-chat-postmessage-4";
    const slackStep = page.getByTestId(`canvas-node-${slackId}`);
    await expect(slackStep).toBeVisible();
    // The key is sealed under a handle of this step (never over another key) and bound to it in its own revision.
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${r0 + 4}`);
    const slackBindings = () =>
      page.evaluate((stepId) => {
        const store = (window as unknown as { __STUDIO_STORE__?: { getState: () => { projectState: { secretRefs: Array<Record<string, string>> } | null } } })
          .__STUDIO_STORE__;
        return (store?.getState().projectState?.secretRefs ?? []).filter((r) => r.targetId === stepId).map((r) => `${r.secretName}=${r.ref}`);
      }, slackId);
    expect(await slackBindings()).toEqual([`AUTHORIZATION_BEARER=sec_wf_workflow_1_node_int_slack_chat_postmessage_4_key`]);

    const slackEdge = page.getByTestId(`rf__edge-e-node-format-template-3-out-${slackId}-in`);
    await expect(slackEdge).toHaveCount(1);
    // One Ctrl+Z undoes the binding (no binding left behind); the next one undoes the add: the step and its edge go.
    await page.locator("body").click({ position: { x: 10, y: 10 } });
    await page.keyboard.press("Control+z");
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${r0 + 5}`);
    await expect.poll(slackBindings).toEqual([]);
    await page.keyboard.press("Control+z");
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${r0 + 6}`);
    await expect(slackStep).toHaveCount(0);
    await expect(slackEdge).toHaveCount(0);

    // A step from a brick that is off says 'Turn on first', with the reason; Enter opens the turn-on sheet (story 9.11),
    // and Cancel changes nothing.
    await page.getByTestId("step-add-node-format-template-3-out").click();
    await expect(picker.getByTestId("step-picker-search")).toBeFocused();
    await page.keyboard.type("credit wallet debit");
    await expect(picker.getByTestId("step-picker-item-credit-wallet.debit")).toContainText("Turn on first");
    await expect(picker.getByTestId("step-picker-off")).toContainText("is off. Turn it on to use this step");
    const r4 = await revision(page);
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("brick-enable-sheet")).toBeVisible();
    await page.getByTestId("brick-enable-cancel").click();
    await expect(page.getByTestId("brick-enable-sheet")).toHaveCount(0);
    expect(new URL(page.url()).pathname).toContain(`/p/${project}/workflows/`);
    expect(await revision(page)).toBe(r4);
  });

  test("story 9.7: Test runs trigger, If and Send message with a sample payload: dots green, the message that would be sent as a table, Not sent, and a failing step's what, why and fix", async ({
    page,
    request,
  }) => {
    // The workflow J2 builds (9.2's API test shape): a brick event trigger, If balance < 50, Send message on yes.
    const project = `e2e-test-run-${Date.now().toString(36)}`;
    const headers = { authorization: `Bearer ${await e2eProjectToken(project)}`, "content-type": "application/json" };
    const ops = await request.post(`/api/projects/${project}/ops`, {
      headers,
      data: {
        author: { type: "human", id: "alice" },
        mode: "apply",
        ops: [
          { opId: "op-mw", type: "enable_brick", brickId: "multi-workspace" },
          { opId: "op-out", type: "enable_brick", brickId: "omnichannel-outbound" },
          {
            opId: "op-wf",
            type: "add_workflow",
            workflow: {
              id: "wf_alert",
              name: "Low balance alert",
              trigger: "core.brick_event",
              nodes: [
                { id: "trig", type: "core.brick_event", label: "Balance changed", data: {} },
                { id: "check", type: "core.if", label: "Below 50", data: { field: "balance", operator: "lt", value: 50 } },
                { id: "send", type: "omnichannel-outbound.send_message", label: "Send message", data: { channel: "email" } },
              ],
              edges: [
                { id: "e1", source: "trig", sourceHandle: "out", target: "check", targetHandle: "in" },
                { id: "e2", source: "check", sourceHandle: "true", target: "send", targetHandle: "in" },
              ],
            },
          },
        ],
      },
    });
    expect(ops.ok()).toBe(true);

    await signIn(page, "alice@example.com", "password12345");
    await pickProject(page, project);
    await page.getByTestId("sidebar-item-workflows").click();
    await pickWorkflow(page, "wf_alert");
    await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });

    // The header's Test: a sample payload, Run test.
    await page.getByTestId("workflow-test-button").click();
    const popover = page.getByTestId("workflow-test");
    await expect(popover).toBeVisible();
    await popover
      .getByTestId("workflow-test-payload")
      .fill(JSON.stringify({ balance: 20, recipient: "priya@example.com", subject: "Low balance", body: "Your balance is below 50 credits." }));
    await popover.getByTestId("workflow-test-run").click();
    const result = popover.getByTestId("workflow-test-result");
    await expect(result).toHaveAttribute("data-passed", "true", { timeout: 15_000 });
    await expect(popover.getByTestId("workflow-test-not-sent-send")).toHaveText("Send message");
    await expect(popover.getByTestId("workflow-test-sent-for-real")).toHaveCount(0);

    // Every status dot is green; Send message says Not sent.
    for (const id of ["trig", "check", "send"]) {
      await expect(page.getByTestId(`node-telemetry-badge-${id}`)).toHaveAttribute("data-status", "succeeded");
      await expect(page.getByTestId(`node-telemetry-badge-${id}`).locator("[data-slot=status-dot]")).toHaveAttribute("data-status", "ok");
    }
    await expect(page.getByTestId("node-test-mark-send")).toHaveAttribute("data-mark", "not_sent");
    await expect(page.getByTestId("node-test-mark-send")).toHaveText("Not sent");

    // The popover passes axe and the tells check.
    await expect(popover).toBeVisible();
    const popoverAxe = await new AxeBuilder({ page }).include("[data-testid=workflow-test]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(popoverAxe.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id)).toEqual([]);
    // The tells check presses Tab once: from the payload it lands on Run test, still inside the popover (focus leaving
    // a popover closes it).
    await popover.getByTestId("workflow-test-payload").focus();
    expect(await measureTells(page, "[data-testid=workflow-test]")).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(popover).toHaveCount(0);

    // Send message's Test tab: the message that would be sent, as a table, marked Not sent; nothing to pin.
    await page.getByTestId("canvas-node-send").click();
    await page.locator("[data-slot=inspector]").getByRole("tab", { name: "Test" }).click();
    await expect(page.getByTestId("test-step-not-sent")).toHaveText("Not sent");
    await expect(page.getByTestId("test-step-would-do")).toContainText("priya@example.com");
    const table = page.getByTestId("test-step-output-table");
    await expect(table).toContainText("priya@example.com");
    await expect(table).toContainText("Your balance is below 50 credits.");
    await expect(page.getByTestId("pin-node-output-button")).toHaveCount(0);
    const tabAxe = await new AxeBuilder({ page }).include("[data-slot=inspector]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(tabAxe.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id)).toEqual([]);
    expect(await measureTells(page, "[data-testid=inspector-test-step-panel]")).toEqual([]);

    // A recipient that isn't an address: Send message fails, with what happened, why and what to do.
    await page.getByTestId("workflow-test-button").click();
    await popover.getByTestId("workflow-test-payload").fill(JSON.stringify({ balance: 20, recipient: "nobody", subject: "Low balance", body: "Hi" }));
    await popover.getByTestId("workflow-test-run").click();
    await expect(result).toHaveAttribute("data-passed", "false", { timeout: 15_000 });
    for (const part of ["what", "why", "fix"]) await expect(popover.getByTestId(`workflow-test-error-${part}-send`)).not.toBeEmpty();
    await expect(page.getByTestId("node-telemetry-badge-send")).toHaveAttribute("data-status", "failed");
    await popover.getByTestId("workflow-test-show-send").click();
    await expect(page.getByTestId("test-step-error-card")).toBeVisible();
    for (const part of ["what", "why", "todo"]) await expect(page.getByTestId(`test-step-error-${part}`)).not.toBeEmpty();
  });

  test("story 9.8: Runs replays a failed run read-only with its failed step marked; reload and Back keep the replay; Open in Monitor shows that run's logs", async ({
    page,
    request,
  }) => {
    test.setTimeout(120_000);
    const project = `e2e-runs-${Date.now().toString(36)}`;
    const headers = { authorization: `Bearer ${await e2eProjectToken(project)}`, "content-type": "application/json" };
    // A webhook -> divide workflow; b = 0 makes the divide step fail (a real core.math step, no brick executor needed).
    const ops = await request.post(`/api/projects/${project}/ops`, {
      headers,
      data: {
        author: { type: "human", id: "alice" },
        mode: "apply",
        ops: [
          {
            opId: "op-wf",
            type: "add_workflow",
            workflow: {
              id: "wf_runs_e2e",
              name: "Split orders",
              trigger: "core.webhook",
              nodes: [
                { id: "step_trigger", type: "core.webhook", label: "Order received", data: { method: "post" } },
                { id: "step_divide", type: "core.math", label: "Split the amount", data: { operation: "div", b: 0 } },
              ],
              edges: [{ id: "e1", source: "step_trigger", sourceHandle: "out", target: "step_divide", targetHandle: "in" }],
            },
          },
        ],
      },
    });
    expect(ops.ok()).toBe(true);
    // Story 11.25: a real run writes to the project's preview data store, so the project's preview sandbox is deployed first.
    await e2eDeployPreviewSandbox(project);
    const runId = "run_e2e_runs_fail";
    const run = await request.post(`/api/projects/${project}/workflows/wf_runs_e2e/runs`, {
      headers,
      data: { runId, triggerType: "manual", triggerPayload: { a: 120 } },
    });
    expect(((await run.json()) as { runStatus: string }).runStatus).toBe("failed");

    await signIn(page, "alice@example.com", "password12345");
    await page.goto(`/p/${project}/workflows/wf_runs_e2e`);
    await expect(page.getByTestId("workflows-page")).toHaveAttribute("data-workflow", "wf_runs_e2e", { timeout: 15_000 });
    const param = (name: string) => new URL(page.url()).searchParams.get(name);

    // Runs opens the drawer: the run, its status in a word and the step that failed.
    await page.getByTestId("workflow-runs-button").click();
    await expect.poll(() => param("drawer")).toBe("runs");
    const drawer = page.getByTestId("runs-drawer");
    const row = drawer.locator(`[role="option"][data-row-id="${runId}"]`);
    await expect(row).toContainText("Failed");
    await expect(row).toContainText("Failed at Split the amount");
    const drawerAxe = await new AxeBuilder({ page }).include("[data-testid=runs-drawer]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(drawerAxe.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id)).toEqual([]);
    await row.focus();
    expect(await measureTells(page, "[data-testid=runs-drawer]")).toEqual([]);

    // Picking it replays it: the banner, the failed step marked, the canvas read-only, all in the URL.
    await row.click();
    const banner = page.getByTestId("run-replay-banner");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("Failed at Split the amount");
    await expect.poll(() => param("run")).toBe(runId);
    await expect.poll(() => param("step")).toBe("step_divide");
    await expect(page.getByTestId("node-telemetry-badge-step_divide")).toHaveAttribute("data-status", "failed");
    await expect(page.getByTestId("workflow-read-only")).toContainText("past run");

    // An edit during the replay is refused: an arrow move in the runs list then Backspace, Delete on the selected
    // step, Ctrl+Z and Ctrl+V send no change, and Auto-Layout is off. The step is still there.
    const writes: string[] = [];
    const onRequest = (req: { method(): string; url(): string }) => {
      if (req.method() !== "GET" && /\/(ops|undo|redo)\b/.test(req.url())) writes.push(req.url());
    };
    page.on("request", onRequest);
    await row.focus();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Backspace");
    await page.getByTestId("canvas-node-step_divide").click();
    await page.keyboard.press("Delete");
    await page.keyboard.press("ControlOrMeta+z");
    await page.keyboard.press("ControlOrMeta+v");
    // Story 9.9: More's writes are disabled with the replay's reason.
    const more = await openMore(page);
    await expect(more.getByTestId("more-autolayout")).toHaveAttribute("aria-disabled", "true");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("canvas-node-step_divide")).toBeVisible();
    await expect(page.getByTestId("run-replay-banner")).toBeVisible();
    page.off("request", onRequest);
    expect(writes).toEqual([]);
    const bannerAxe = await new AxeBuilder({ page })
      .include("[data-testid=run-replay-banner]")
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .analyze();
    expect(bannerAxe.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id)).toEqual([]);
    await page.getByTestId("replay-open-in-monitor").focus();
    expect(await measureTells(page, "[data-testid=run-replay-banner]")).toEqual([]);

    // A reload is back in the same replay, drawer open.
    await page.reload();
    await expect(page.getByTestId("run-replay-banner")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("node-telemetry-badge-step_divide")).toHaveAttribute("data-status", "failed");
    await expect(page.getByTestId("runs-drawer")).toBeVisible();

    // Exit leaves the replay (a push) and puts focus back on Runs, and Back returns to it.
    await page.getByTestId("exit-run-replay-button").click();
    await expect(page.getByTestId("run-replay-banner")).toHaveCount(0);
    await expect.poll(() => param("run")).toBeNull();
    await expect(page.getByTestId("workflow-runs-button")).toBeFocused();
    await page.goBack();
    await expect(page.getByTestId("run-replay-banner")).toBeVisible({ timeout: 15_000 });

    // Open in Monitor: Monitor's Logs tab (story 11.8), filtered to this run; the replay is left.
    await page.getByTestId("replay-open-in-monitor").click();
    await expect(page.getByTestId("structured-logs-panel")).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/p/${project}/monitor`);
    await expect.poll(() => param("tab")).toBe("logs");
    await expect.poll(() => param("run")).toBe(runId);
    await expect(page.getByTestId("logs-filter-run")).toHaveValue(runId);
    await expect(page.getByTestId("run-replay-banner")).toHaveCount(0);

    // Back returns to the replay Open in Monitor left.
    await page.goBack();
    await expect(page.getByTestId("run-replay-banner")).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => param("run")).toBe(runId);
    await expect(page.getByTestId("node-telemetry-badge-step_divide")).toHaveAttribute("data-status", "failed");
  });

  test("story 9.9: More renames, auto-lays out, copies and pastes, compares, toggles pinned data, reruns a replayed step, runs for real and deletes; each edit undoes with one Ctrl+Z", async ({
    page,
    request,
  }) => {
    test.setTimeout(150_000);
    const project = `e2e-more-${Date.now().toString(36)}`;
    const headers = { authorization: `Bearer ${await e2eProjectToken(project)}`, "content-type": "application/json" };
    const ops = await request.post(`/api/projects/${project}/ops`, {
      headers,
      data: {
        author: { type: "human", id: "alice" },
        mode: "apply",
        ops: [
          {
            opId: "op-wf-more",
            type: "add_workflow",
            workflow: {
              id: "wf_more",
              name: "Split orders",
              trigger: "core.webhook",
              nodes: [
                { id: "step_trigger", type: "core.webhook", label: "Order received", data: { method: "post" } },
                { id: "step_divide", type: "core.math", label: "Split the amount", data: { operation: "div", b: 0 } },
              ],
              edges: [{ id: "e1", source: "step_trigger", sourceHandle: "out", target: "step_divide", targetHandle: "in" }],
            },
          },
          { opId: "op-wf-other", type: "add_workflow", workflow: { id: "wf_other", name: "Refunds", trigger: { kind: "manual" }, nodes: [], edges: [] } },
        ],
      },
    });
    expect(ops.ok()).toBe(true);
    // Story 11.25: a real run writes to the project's preview data store, so the project's preview sandbox is deployed first.
    await e2eDeployPreviewSandbox(project);
    const runId = "run_e2e_more_fail";
    const run = await request.post(`/api/projects/${project}/workflows/wf_more/runs`, {
      headers,
      data: { runId, triggerType: "manual", triggerPayload: { a: 120 } },
    });
    expect(((await run.json()) as { runStatus: string }).runStatus).toBe("failed");

    await signIn(page, "alice@example.com", "password12345");
    await page.goto(`/p/${project}/workflows/wf_more`);
    await expect(page.getByTestId("workflows-page")).toHaveAttribute("data-workflow", "wf_more", { timeout: 15_000 });
    const chip = page.getByTestId("env-chip");
    const atRevision = (n: number) => expect(chip).toHaveAttribute("data-current-revision", `r${n}`);
    const writes: string[] = [];
    page.on("request", (req) => {
      if (req.method() !== "GET") writes.push(new URL(req.url()).pathname);
    });

    // More opens from the header; it passes axe and the tells check.
    const menu = await openMore(page);
    const axe = await new AxeBuilder({ page })
      .include("[data-testid=workflow-bar]")
      .include("[role=menu]")
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .analyze();
    expect(axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id)).toEqual([]);
    if (await menu.isVisible()) await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    // The tells check presses Tab (which would close a menu), so it reads the bar; the confirm panel is read below.
    expect(await measureTells(page, "[data-testid=workflow-bar]")).toEqual([]);
    await page.getByTestId("workflow-more-button").focus();
    await expect(page.getByTestId("workflow-more-button")).toBeFocused();
    let rev = await revision(page);

    // Rename: one revision, one Ctrl+Z.
    await chooseMore(page, "more-rename");
    const field = page.getByRole("textbox", { name: "Workflow name" });
    await field.fill("Paid orders");
    await field.press("Enter");
    await atRevision((rev += 1));
    await expect(page.getByTestId("workflow-switcher")).toContainText("Paid orders");
    await expect(page.getByTestId("workflow-more-button")).toBeFocused();
    await page.keyboard.press("ControlOrMeta+z");
    await atRevision((rev += 1));
    await expect(page.getByTestId("workflow-switcher")).toContainText("Split orders");

    // Auto-layout: one revision, one Ctrl+Z.
    await chooseMore(page, "more-autolayout");
    await atRevision((rev += 1));
    await page.keyboard.press("ControlOrMeta+z");
    await atRevision((rev += 1));

    // Copy and paste: the copy is one revision; one Ctrl+Z takes it away.
    await page.getByTestId("canvas-node-step_divide").click();
    await chooseMore(page, "more-copy");
    await chooseMore(page, "more-paste");
    await expect(page.getByTestId("canvas-node-step_divide-copy-1")).toBeVisible();
    await atRevision((rev += 1));
    await page.getByTestId("workflow-more-button").focus();
    await page.keyboard.press("ControlOrMeta+z");
    await atRevision((rev += 1));
    await expect(page.getByTestId("canvas-node-step_divide-copy-1")).toHaveCount(0);

    // Compare: the restyled banner; comparing is read-only (Delete and More's writes send nothing); Exit compare ends it.
    await chooseMore(page, "more-compare");
    const compare = page.getByTestId("canvas-visual-diff-banner");
    await expect(compare).toBeVisible();
    const before = writes.length;
    // The removed copy shows as a ghost 40px down and right of it: click the step's top-left corner.
    await page.getByTestId("canvas-node-step_divide").click({ position: { x: 12, y: 12 }, timeout: 10_000 });
    await page.keyboard.press("Delete");
    await expect(page.getByTestId("more-error")).toContainText(COMPARE_COPY.readOnly);
    const compareAxe = await new AxeBuilder({ page })
      .include("[data-testid=canvas-visual-diff-banner]")
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .analyze();
    expect(compareAxe.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id)).toEqual([]);
    const comparing = await openMore(page);
    for (const id of ["more-autolayout", "more-paste", "more-delete"]) await expect(comparing.getByTestId(id)).toHaveAttribute("aria-disabled", "true");
    await expect(comparing.getByTestId("more-compare")).toContainText("Exit compare");
    await comparing.getByTestId("more-compare").click({ timeout: 10_000 });
    await expect(compare).toHaveCount(0);
    await expect(page.getByTestId("canvas-node-step_divide")).toBeVisible();
    expect(writes.slice(before).filter((p) => p.endsWith("/ops"))).toEqual([]);
    await atRevision(rev);

    // Pinned data: on, then off, its state under its label.
    const pins = await openMore(page);
    await expect(pins.getByTestId("more-pinned")).toHaveAttribute("aria-checked", "true");
    await pins.getByTestId("more-pinned").click();
    await expect((await openMore(page)).getByTestId("more-pinned")).toHaveAttribute("aria-checked", "false");
    await page.keyboard.press("Escape");

    // Rerun from step: disabled with the reason until a run is replayed and a step selected; then it reruns in preview.
    await expect((await openMore(page)).getByTestId("more-rerun")).toHaveAttribute("aria-disabled", "true");
    await page.keyboard.press("Escape");
    await page.getByTestId("workflow-runs-button").click();
    await page.getByTestId("runs-drawer").locator(`[role="option"][data-row-id="${runId}"]`).click();
    await expect(page.getByTestId("run-replay-banner")).toBeVisible();
    await expect.poll(() => new URL(page.url()).searchParams.get("step")).toBe("step_divide");
    const replayMore = await openMore(page);
    await expect(replayMore.getByTestId("more-rerun")).not.toHaveAttribute("aria-disabled", "true");
    await replayMore.getByTestId("more-rerun").click();
    await expect.poll(() => writes.some((p) => p.endsWith(`/runs/${runId}/rerun`))).toBe(true);
    await expect(page.getByTestId("more-error")).toHaveCount(0);
    await page.getByTestId("exit-run-replay-button").click();
    await expect(page.getByTestId("run-replay-banner")).toHaveCount(0);

    // Run for real in preview: nothing here reaches outside Studio, so it runs at once, for real, in preview.
    await chooseMore(page, "more-run-real");
    await expect.poll(() => writes.filter((p) => p.endsWith("/workflows/wf_more/runs")).length).toBe(1);

    // Delete workflow: an inline confirm, then the workflow goes and Refunds opens; one Ctrl+Z puts it back (the
    // server accepts the stored inverse).
    rev = await revision(page);
    await chooseMore(page, "more-delete");
    const confirm = page.getByTestId("more-confirm");
    await expect(confirm).toContainText("Delete Split orders?");
    const confirmAxe = await new AxeBuilder({ page }).include("[data-testid=more-confirm]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(confirmAxe.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id)).toEqual([]);
    expect(await measureTells(page, "[data-testid=more-confirm]")).toEqual([]);
    await confirm.getByTestId("more-confirm-go").click();
    await atRevision((rev += 1));
    await expect(page.getByTestId("workflow-switcher")).toHaveAttribute("data-current", "wf_other");
    await expect(page.getByTestId("workflow-more-button")).toBeFocused();
    await page.keyboard.press("ControlOrMeta+z");
    await atRevision((rev += 1));
    await page.getByTestId("workflow-switcher").click();
    await expect(page.getByTestId("workflow-switcher-item-wf_more")).toBeVisible();
    await page.getByTestId("workflow-switcher-item-wf_more").click();
    await expect(page.getByTestId("canvas-node-step_divide")).toBeVisible();

    // No legacy toolbar edit button is left.
    for (const id of [
      "workflow-autolayout-button",
      "canvas-copy-button",
      "canvas-paste-button",
      "delete-selected-button",
      "compare-on-canvas-button",
      "use-pinned-data-toggle",
    ]) {
      await expect(page.getByTestId(id)).toHaveCount(0);
    }
  });

  test("story 9.9 review: Run for real names the step that sends; the toast's Undo goes once another change is on top; Ctrl+V and Ctrl+Z are refused while comparing and while a suggested change shows", async ({
    page,
    request,
  }) => {
    test.setTimeout(150_000);
    const project = `e2e-more-lock-${Date.now().toString(36)}`;
    const token = await e2eProjectToken(project);
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const seeded = await request.post(`/api/projects/${project}/ops`, {
      headers,
      data: {
        author: { type: "human", id: "alice" },
        mode: "apply",
        ops: [
          {
            opId: "op-wf-send",
            type: "add_workflow",
            workflow: {
              id: "wf_send",
              name: "Charge orders",
              trigger: "core.webhook",
              nodes: [
                { id: "step_trigger", type: "core.webhook", label: "Order received", data: { method: "post" } },
                { id: "step_call", type: "core.http_request", label: "Charge the bank", data: { url: "https://bank.example/charge", method: "post" } },
                { id: "step_split", type: "core.math", label: "Split the amount", data: { operation: "div", b: 2 } },
              ],
              edges: [
                { id: "e1", source: "step_trigger", sourceHandle: "out", target: "step_call", targetHandle: "in" },
                { id: "e2", source: "step_call", sourceHandle: "out", target: "step_split", targetHandle: "in" },
              ],
            },
          },
        ],
      },
    });
    expect(seeded.ok()).toBe(true);

    await signIn(page, "alice@example.com", "password12345");
    await page.goto(`/p/${project}/workflows/wf_send`);
    await expect(page.getByTestId("workflows-page")).toHaveAttribute("data-workflow", "wf_send", { timeout: 15_000 });
    await expect(page.getByTestId("canvas-node-step_call")).toBeVisible({ timeout: 15_000 });
    const chip = page.getByTestId("env-chip");
    const atRevision = (n: number) => expect(chip).toHaveAttribute("data-current-revision", `r${n}`);
    const writes: string[] = [];
    page.on("request", (req) => {
      if (req.method() !== "GET") writes.push(new URL(req.url()).pathname);
    });
    const changes = () => writes.filter((p) => /\/(ops|undo|redo)$/.test(p) || p.endsWith("/runs"));
    let rev = await revision(page);

    // Run for real: the confirm names the HTTP step that really sends and takes focus on Cancel; Cancel sends nothing.
    await chooseMore(page, "more-run-real");
    const confirm = page.getByTestId("more-confirm");
    await expect(confirm).toHaveAttribute("role", "group");
    await expect(confirm.getByTestId("more-confirm-step")).toHaveText(["Charge the bank"]);
    await expect(confirm.getByTestId("more-confirm-cancel")).toBeFocused();
    await confirm.getByTestId("more-confirm-cancel").click();
    await expect(confirm).toHaveCount(0);
    expect(changes()).toEqual([]);

    // The Delete key's toast offers Undo only while that delete is the latest change.
    await page.getByTestId("canvas-node-step_split").click({ timeout: 10_000 });
    await page.keyboard.press("Delete");
    await atRevision((rev += 1));
    await expect(page.getByTestId("canvas-undo-toast")).toBeVisible();
    await chooseMore(page, "more-autolayout");
    await atRevision((rev += 1));
    await expect(page.getByTestId("canvas-undo-toast")).toHaveCount(0);

    // Comparing is read-only: Ctrl+V and Ctrl+Z write nothing and say why in the page's one alert.
    await page.getByTestId("canvas-node-step_call").click({ timeout: 10_000 });
    await chooseMore(page, "more-copy");
    await chooseMore(page, "more-compare");
    await expect(page.getByTestId("canvas-visual-diff-banner")).toBeVisible();
    const beforeCompare = changes().length;
    await page.keyboard.press("ControlOrMeta+v");
    await expect(page.getByTestId("more-error")).toContainText(COMPARE_COPY.readOnly);
    await page.getByTestId("more-error-dismiss").click();
    await expect(page.getByTestId("more-error")).toHaveCount(0);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(page.getByTestId("more-error")).toContainText(COMPARE_COPY.readOnly);
    await expect(page.getByRole("alert").filter({ hasText: COMPARE_COPY.readOnly })).toHaveCount(1);
    expect(changes().slice(beforeCompare)).toEqual([]);
    await atRevision(rev);
    await page.getByTestId("exit-canvas-visual-diff-button").click();
    await expect(page.getByTestId("canvas-visual-diff-banner")).toHaveCount(0);

    // A suggested change's preview locks the canvas too: More's writes say why, Ctrl+Z and Delete write nothing.
    const mcp = await request.post("/mcp", {
      headers: { ...headers, "x-mcp-client-id": "agent:claude-code", "x-mcp-client-name": "Claude Desktop" },
      data: {
        jsonrpc: "2.0",
        id: 9901,
        method: "tools/call",
        params: {
          name: "apply_ops",
          arguments: {
            project,
            baseRev: rev,
            mode: "propose",
            summary: "Rename the bank step",
            ops: [{ opId: "p-rename", type: "update_node", workflowId: "wf_send", nodeId: "step_call", label: "Charge the card" }],
          },
        },
      },
    });
    expect(mcp.status()).toBe(200);
    const rpc = (await mcp.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(rpc.result.isError).not.toBe(true);
    const proposalId = (JSON.parse(rpc.result.content[0]!.text) as { proposalId: string }).proposalId;
    await page.goto(`/p/${project}/workflows/wf_send?proposal=${proposalId}`);
    await expect(page.getByTestId("proposal-preview-strip")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("canvas-node-step_call")).toBeVisible({ timeout: 15_000 });
    const previewing = await openMore(page);
    for (const id of ["more-autolayout", "more-delete", "more-run-real"]) await expect(previewing.getByTestId(id)).toHaveAttribute("aria-disabled", "true");
    await page.keyboard.press("Escape");
    const beforePreview = changes().length;
    await page.getByTestId("canvas-node-step_call").click({ position: { x: 12, y: 12 }, timeout: 10_000 });
    await page.keyboard.press("Delete");
    await expect(page.getByTestId("more-error")).toContainText(COMPARE_COPY.proposalReadOnly);
    await page.getByTestId("more-error-dismiss").click();
    await page.keyboard.press("ControlOrMeta+z");
    await expect(page.getByTestId("more-error")).toContainText(COMPARE_COPY.proposalReadOnly);
    await expect(page.getByTestId("canvas-node-step_call")).toBeVisible();
    expect(changes().slice(beforePreview)).toEqual([]);
    await atRevision(rev);
  });

  test("story 9.10: builds trigger, If and a step, rewires, reorders, deletes and undoes, and fits the view with the keyboard only; a selected wire has Remove; axe and the tells check pass", async ({
    page,
  }) => {
    test.setTimeout(150_000);
    await signIn(page, "alice@example.com", "password12345");
    await newProject(page);
    await page.getByTestId("sidebar-item-workflows").click();
    await page.getByTestId("workflows-empty").getByRole("button", { name: "New workflow" }).click();
    await expect(page.getByTestId("workflow-switcher")).toHaveAttribute("data-current", "wf-workflow-1");
    const chip = page.getByTestId("env-chip");
    let rev = await revision(page);
    const atRevision = (n: number) => expect(chip).toHaveAttribute("data-current-revision", `r${n}`);

    // Build: the trigger with Enter on its kind; an If at the trigger's '+'; a step on the If's yes output.
    await page.getByTestId("trigger-chooser-kind-webhook").focus();
    await page.keyboard.press("Enter");
    await atRevision((rev += 1));
    const trigger = page.getByTestId("canvas-node-trigger");
    await trigger.focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await page.keyboard.type("if condition");
    await page.keyboard.press("Enter");
    await atRevision((rev += 1));
    const ifStep = page.getByTestId("canvas-node-node-if-2");
    await expect(ifStep).toBeFocused();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect(page.getByTestId("step-add-node-if-2-true")).toBeFocused();
    await page.keyboard.press("Enter");
    await page.keyboard.type("format template");
    await page.keyboard.press("Enter");
    await atRevision((rev += 1));
    const format = page.getByTestId("canvas-node-node-format-template-3");
    await expect(format).toBeFocused();
    await expect(page.getByTestId("rf__edge-e-node-if-2-true-node-format-template-3-in")).toHaveCount(1);

    // Rewire with 'Connect to…' (C): on the If's yes output, Remove the wire to the step; then on its no output, connect it.
    await ifStep.focus();
    await page.keyboard.press("c");
    const connect = page.getByRole("dialog", { name: /^Connect .+ to…$/ });
    await expect(connect).toBeVisible();
    await page.keyboard.press("Shift+Tab");
    const yes = connect.getByRole("radio", { name: "yes" });
    while (!(await yes.isChecked())) await page.keyboard.press("ArrowRight");
    const removeYes = connect.getByTestId("connect-wire-remove-e-node-if-2-true-node-format-template-3-in");
    await removeYes.focus();
    await page.keyboard.press("Enter");
    await atRevision((rev += 1));
    await expect(removeYes).toHaveCount(0);
    // Said inside the dialog.
    await expect(connect.getByRole("status")).toHaveText(/^Removed the wire to /);
    const target = connect.getByTestId("connect-to-option-node-format-template-3-in");
    await expect(target).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("ArrowRight");
    await expect(connect.getByRole("radio", { name: "no" })).toBeChecked();
    await page.keyboard.press("Tab");
    await expect(target).toBeFocused();
    // The dialog passes axe and the tells check.
    await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
    const connectAxe = await new AxeBuilder({ page }).include("[data-slot=dialog]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(connectAxe.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id)).toEqual([]);
    expect(await measureTells(page, "[data-slot=dialog]")).toEqual([]);
    // (The tells check moves focus to measure the rings; back on the step that can take the wire.)
    await target.focus();
    await page.keyboard.press("Enter");
    await atRevision((rev += 1));
    await expect(connect).toHaveCount(0);
    await expect(ifStep).toBeFocused();
    await expect(page.getByTestId("rf__edge-e-node-if-2-false-node-format-template-3-in")).toHaveCount(1);
    await expect(page.getByTestId("rf__edge-e-node-if-2-true-node-format-template-3-in")).toHaveCount(0);
    // One Ctrl+Z undoes the new wire, the next brings back the removed one; Ctrl+Shift+Z redoes both.
    const noWire = page.getByTestId("rf__edge-e-node-if-2-false-node-format-template-3-in");
    const yesWire = page.getByTestId("rf__edge-e-node-if-2-true-node-format-template-3-in");
    await page.keyboard.press("ControlOrMeta+z");
    await atRevision((rev += 1));
    await expect(noWire).toHaveCount(0);
    await expect(yesWire).toHaveCount(0);
    await page.keyboard.press("ControlOrMeta+z");
    await atRevision((rev += 1));
    await expect(yesWire).toHaveCount(1);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await atRevision((rev += 1));
    await expect(yesWire).toHaveCount(0);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await atRevision((rev += 1));
    await expect(noWire).toHaveCount(1);
    await expect(yesWire).toHaveCount(0);

    // Reorder: select the step (Space), then More's Move step up swaps it with the If, in one revision; Tab follows.
    const order = () => page.locator("[aria-roledescription=step]").evaluateAll((els) => els.map((el) => el.getAttribute("data-testid")));
    expect(await order()).toEqual(["canvas-node-trigger", "canvas-node-node-if-2", "canvas-node-node-format-template-3"]);
    await format.focus();
    await page.keyboard.press("Space");
    await expect(format).toHaveAttribute("data-selected", "true");
    await page.getByTestId("workflow-more-button").focus();
    await page.keyboard.press("Enter");
    const more = page.getByRole("menu");
    await expect(more).toBeVisible();
    await more.getByTestId("more-move-up").focus();
    await page.keyboard.press("Enter");
    await atRevision((rev += 1));
    await expect.poll(order).toEqual(["canvas-node-trigger", "canvas-node-node-format-template-3", "canvas-node-node-if-2"]);
    // One Ctrl+Z puts it back.
    await page.keyboard.press("ControlOrMeta+z");
    await atRevision((rev += 1));
    await expect.poll(order).toEqual(["canvas-node-trigger", "canvas-node-node-if-2", "canvas-node-node-format-template-3"]);

    // Delete removes the step with the toast's Undo; one Ctrl+Z brings it back.
    await format.focus();
    await page.keyboard.press("Delete");
    await atRevision((rev += 1));
    const toastCard = page.getByTestId("canvas-undo-toast");
    await expect(toastCard).toBeVisible();
    await expect(toastCard).toContainText(/^Deleted /);
    expect(await measureTells(page, "[data-testid=canvas-undo-toast]")).toEqual([]);
    await expect(format).toHaveCount(0);
    await page.keyboard.press("ControlOrMeta+z");
    await atRevision((rev += 1));
    await expect(format).toBeVisible();
    await expect(toastCard).toHaveCount(0);

    // The zoom cluster floats bottom-left; zoom out from the keyboard, then F fits the view again.
    const dock = page.getByTestId("canvas-dock");
    const canvasEl = page.getByTestId("workflow-reactflow-canvas");
    const canvasBox = (await canvasEl.boundingBox())!;
    const dockBox = (await dock.boundingBox())!;
    expect(dockBox.x - canvasBox.x).toBeLessThan(40);
    expect(canvasBox.y + canvasBox.height - (dockBox.y + dockBox.height)).toBeLessThan(40);
    const level = page.getByTestId("canvas-zoom-level");
    await page.getByTestId("canvas-zoom-out").focus();
    await page.keyboard.press("f");
    // Fit glides for 150ms; read the level once it has settled.
    let fitted = "";
    await expect
      .poll(async () => {
        const now = (await level.textContent()) ?? "";
        const settled = now === fitted;
        fitted = now;
        return settled;
      })
      .toBe(true);
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await expect(level).not.toHaveText(fitted);
    expect(await measureTells(page, "[data-testid=canvas-dock]")).toEqual([]);
    await page.getByTestId("canvas-zoom-out").focus();
    await page.keyboard.press("f");
    await expect(level).toHaveText(fitted);

    // A selected wire has a Remove control (the pointer's way); Ctrl+Z restores the wire.
    const wire = page.getByTestId("rf__edge-e-trigger-out-node-if-2-in");
    // The wire runs straight down from the trigger to the If: press its middle.
    const from = (await trigger.boundingBox())!;
    const to = (await ifStep.boundingBox())!;
    await page.mouse.click(from.x + from.width / 2, (from.y + from.height + to.y) / 2);
    const remove = page.getByTestId("wire-remove-e-trigger-out-node-if-2-in");
    await expect(remove).toBeVisible();
    await expect(remove).toHaveAccessibleName(/^Remove the wire from .+ to .+$/);
    await remove.click();
    await atRevision((rev += 1));
    await expect(wire).toHaveCount(0);
    await page.keyboard.press("ControlOrMeta+z");
    await atRevision((rev += 1));
    await expect(wire).toHaveCount(1);

    // Focus is never hidden under the floating header: with the trigger panned under it, moving to it from the keyboard
    // pans it clear.
    const bar = (await page.getByTestId("workflow-bar").boundingBox())!;
    const before = (await trigger.boundingBox())!;
    const grabX = canvasBox.x + canvasBox.width - 60;
    const grabY = canvasBox.y + canvasBox.height - 60;
    await page.mouse.move(grabX, grabY);
    await page.mouse.down();
    await page.mouse.move(grabX, grabY - (before.y - bar.y) - 6, { steps: 8 });
    await page.mouse.up();
    expect((await trigger.boundingBox())!.y).toBeLessThan(bar.y + bar.height);
    await ifStep.focus();
    await page.keyboard.press("ArrowUp");
    await expect(trigger).toBeFocused();
    await expect.poll(async () => (await trigger.boundingBox())!.y).toBeGreaterThanOrEqual(bar.y + bar.height);

    // Axe on the whole canvas with the inspector open, then the step picker, then the runs drawer.
    const pageAxe = async () => {
      const result = await new AxeBuilder({ page }).include("[data-testid=workflows-page]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
      const serious = result.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
      expect(
        serious.map((v) => v.id),
        JSON.stringify(serious.map((v) => v.nodes.map((n) => [n.target, n.failureSummary]))),
      ).toEqual([]);
    };
    await ifStep.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("[data-slot=inspector]")).toBeFocused();
    await pageAxe();
    await format.focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("step-picker")).toBeVisible();
    await pageAxe();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("step-picker")).toHaveCount(0);
    await page.getByTestId("workflow-runs-button").focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("runs-drawer")).toBeVisible();
    await pageAxe();
  });

  test("story 9.11: picking Send message with its brick off opens the turn-on sheet; confirm turns it on and adds the step on yes in one revision, one Ctrl+Z restores both, cancel changes nothing, axe passes", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await signIn(page, "alice@example.com", "password12345");
    // Its own project: no state shared with another spec.
    await newProject(page);
    await page.getByTestId("sidebar-item-workflows").click();
    await page.getByTestId("workflows-empty").getByRole("button", { name: "New workflow" }).click();
    await expect(page.getByTestId("workflow-switcher")).toHaveAttribute("data-current", "wf-workflow-1");
    await chooseTrigger(page, "webhook");
    await addStep(page, "trigger", "core.if", { search: "if condition", id: "node-if-2" });
    const chip = page.getByTestId("env-chip");
    const atRevision = (n: number) => expect(chip).toHaveAttribute("data-current-revision", `r${n}`);
    const brickOn = () =>
      page.evaluate(() => {
        const store = (window as unknown as { __STUDIO_STORE__?: { getState: () => { projectState: { bricks: Array<{ id: string }> } | null } } })
          .__STUDIO_STORE__;
        return (store?.getState().projectState?.bricks ?? []).some((b) => b.id === "omnichannel-outbound");
      });
    expect(await brickOn()).toBe(false);
    const r0 = await revision(page);

    // Send message on the If's yes output: its brick is off, so picking it opens the sheet in place of the picker.
    const plus = page.getByTestId("step-add-node-if-2-true");
    const openSheet = async () => {
      await plus.click();
      const picker = page.getByTestId("step-picker");
      await picker.getByTestId("step-picker-search").fill("send message");
      const row = picker.getByTestId("step-picker-item-omnichannel-outbound.send_message");
      await expect(row).toContainText("Turn on first");
      await row.click();
      await expect(picker).toHaveCount(0);
      const sheet = page.getByTestId("brick-enable-sheet");
      await expect(sheet).toBeVisible();
      return sheet;
    };
    await openSheet();
    await expect(page.getByRole("dialog")).toContainText("Turn on");
    await expect(page.getByTestId("brick-enable-requires")).toBeVisible();
    await expect(page.getByTestId("brick-enable-adds")).toContainText("Send Outbound Message");
    await expect(page.getByTestId("brick-enable-conflicts")).toHaveCount(0);
    await expect(page.getByTestId("brick-enable-extra-step")).toHaveText(/^This also adds Send Outbound Message after .+: yes, in the same change\.$/);

    // axe with the sheet open.
    const axe = await new AxeBuilder({ page }).include("[data-slot=sheet]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id)).toEqual([]);

    // Cancel changes nothing, and focus goes back to the '+'.
    await page.getByTestId("brick-enable-cancel").click();
    await expect(page.getByTestId("brick-enable-sheet")).toHaveCount(0);
    await expect(plus).toBeFocused();
    expect(await revision(page)).toBe(r0);
    expect(await brickOn()).toBe(false);
    await expect(page.locator("[data-testid^=canvas-node-node-omnichannel]")).toHaveCount(0);

    // Confirm: the brick turns on and Send message hangs off yes, in one revision; its card has focus.
    await openSheet();
    await page.getByTestId("brick-enable-confirm").click();
    await expect(page.getByTestId("brick-enable-sheet")).toHaveCount(0);
    await atRevision(r0 + 1);
    expect(await brickOn()).toBe(true);
    const send = page.getByTestId("canvas-node-node-omnichannel-outbound-send-message-3");
    await expect(send).toBeVisible();
    await expect(send).toBeFocused();
    const edge = page.getByTestId("rf__edge-e-node-if-2-true-node-omnichannel-outbound-send-message-3-in");
    await expect(edge).toHaveCount(1);

    // One Ctrl+Z restores both: the brick is off and the step and its wire are gone.
    await page.locator("body").click({ position: { x: 10, y: 10 } });
    await page.keyboard.press("Control+z");
    await atRevision(r0 + 2);
    await expect.poll(brickOn).toBe(false);
    await expect(send).toHaveCount(0);
    await expect(edge).toHaveCount(0);
  });

  test("story 9.13: an event trigger on a table, an If on its record.status pill, Send message turned on from the sheet with Send to and Message settings, and Test passes: Not sent, the message that would be sent, nothing sent", async ({
    page,
  }) => {
    test.setTimeout(150_000);
    await signIn(page, "alice@example.com", "password12345");
    await newProject(page);
    const chip = page.getByTestId("env-chip");
    type Flow = { id: string; nodes: Array<{ id: string; type: string; data?: Record<string, unknown> }> };
    const flow = () =>
      page.evaluate(() => {
        const store = (window as unknown as { __STUDIO_STORE__?: { getState: () => { projectState: { workflows: unknown[] } | null } } }).__STUDIO_STORE__;
        return (store?.getState().projectState?.workflows ?? []).find((w) => (w as { id: string }).id === "wf-workflow-1") as Flow | undefined;
      });
    const dataOf = async (id: string) => (await flow())?.nodes.find((n) => n.id === id)?.data ?? {};

    // A table, so the Data tables brick declares its event.
    await page.getByTestId("sidebar-item-data").click();
    await page.getByTestId("data-new-table").click();
    const sheet = page.locator("[data-slot=sheet]");
    await sheet.getByTestId("new-table-name").fill("wallets");
    await sheet.getByTestId("new-table-field-name").fill("status");
    await sheet.getByTestId("new-table-create").click();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByTestId("entity-list-item-wallets")).toBeVisible();

    // The event trigger, bound to wallets.
    await page.getByTestId("sidebar-item-workflows").click();
    await page.getByTestId("workflows-empty").getByRole("button", { name: "New workflow" }).click();
    await expect(page.getByTestId("workflow-switcher")).toHaveAttribute("data-current", "wf-workflow-1");
    await chooseTrigger(page, "event", "dynamic-entities.record_created");
    await selectStep(page, "trigger");
    await chooseSetting(page, "entity", "wallets");
    await saveStep(page);

    // The If's field is the trigger's record.status, picked from 'Data from earlier steps': the path the run has.
    await addStep(page, "trigger", "core.if", { search: "if condition", id: "node-if-2" });
    await selectStep(page, "node-if-2");
    await setting(page, "field").getByRole("button", { name: "Data from earlier steps" }).click();
    const tree = page.getByRole("tree", { name: "Upstream fields" });
    await expect(tree.locator('[role="treeitem"][title="steps.trigger.output.status"]')).toHaveCount(0);
    await page.keyboard.press("Escape");
    await insertPill(page, "field", "trigger", "record.status");
    await expect(pills(page, "field")).toHaveText(["status"]);
    await fillSetting(page, "value", "low");
    await saveStep(page);
    expect((await dataOf("node-if-2")).field).toBe("{{steps.trigger.output.record.status}}");

    // Send message from the picker on yes: its brick is off, so the sheet turns it on and adds the step.
    const plus = page.getByTestId("step-add-node-if-2-true");
    await bringIntoView(page, plus);
    await plus.click();
    const picker = page.getByTestId("step-picker");
    await picker.getByTestId("step-picker-search").fill("send message");
    await picker.getByTestId("step-picker-item-omnichannel-outbound.send_message").click();
    await page.getByTestId("brick-enable-confirm").click();
    await expect(page.getByTestId("brick-enable-sheet")).toHaveCount(0);
    const sendId = "node-omnichannel-outbound-send-message-3";
    await expect(page.getByTestId(`canvas-node-${sendId}`)).toBeVisible();

    // Its message from its settings: Send to as text, Message with the record's status as a pill.
    await selectStep(page, sendId);
    await fillSetting(page, "to", "priya@example.com");
    await fillSetting(page, "body", "Your wallet is ");
    await insertPill(page, "body", "trigger", "record.status");
    await saveStep(page);
    expect(await dataOf(sendId)).toMatchObject({ to: "priya@example.com", body: "Your wallet is {{steps.trigger.output.record.status}}" });
    const before = await chip.getAttribute("data-current-revision");

    // Test with the table's record as the sample: it passes, Send message is Not sent, nothing is sent.
    await page.getByTestId("workflow-test-button").click();
    const popover = page.getByTestId("workflow-test");
    await popover.getByTestId("workflow-test-payload").fill(JSON.stringify({ status: "low" }));
    const response = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname.endsWith("/workflows/wf-workflow-1/runs"));
    await popover.getByTestId("workflow-test-run").click();
    const run = (await (await response).json()) as { mode?: string; notSent?: string[]; sentForReal?: string[]; stepErrors?: unknown };
    expect(run.mode).toBe("test");
    expect(run.sentForReal).toEqual([]);
    expect(run.notSent, JSON.stringify(run.stepErrors ?? {})).toEqual([sendId]);
    await expect(popover.getByTestId("workflow-test-result")).toHaveAttribute("data-passed", "true");
    await expect(popover.getByTestId(`workflow-test-not-sent-${sendId}`)).toBeVisible();
    await expect(popover.getByTestId("workflow-test-sent-for-real")).toHaveCount(0);
    for (const id of ["trigger", "node-if-2", sendId]) {
      await expect(page.getByTestId(`node-telemetry-badge-${id}`)).toHaveAttribute("data-status", "succeeded");
    }
    await expect(page.getByTestId(`node-test-mark-${sendId}`)).toHaveText("Not sent");
    await page.keyboard.press("Escape");
    await expect(popover).toHaveCount(0);

    // Its Test tab shows the message that would be sent, built from the settings and the record.
    await selectStep(page, sendId);
    await page.locator("[data-slot=inspector]").getByRole("tab", { name: "Test" }).click();
    await expect(page.getByTestId("test-step-not-sent")).toHaveText("Not sent");
    await expect(page.getByTestId("test-step-would-do")).toContainText("priya@example.com");
    await expect(page.getByTestId("test-step-output-table")).toContainText("Your wallet is low");
    // A test is not a change.
    await expect(chip).toHaveAttribute("data-current-revision", before ?? "");
  });

  test("story 9.13: with a step selected after a test run, Rename workflow keeps the name field focused, by mouse and by keyboard", async ({ page }) => {
    test.setTimeout(120_000);
    await signIn(page, "alice@example.com", "password12345");
    await newProject(page);
    await page.getByTestId("sidebar-item-workflows").click();
    await newWorkflow(page, "Order Intake");
    await chooseTrigger(page, "manual");

    // A test run, so focus has been on Test; then a step is selected.
    await page.getByTestId("workflow-test-button").click();
    await page.getByTestId("workflow-test-payload").fill('{"a":1}');
    await page.getByTestId("workflow-test-run").click();
    await expect(page.getByTestId("workflow-test-result")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("workflow-test")).toHaveCount(0);
    await selectStep(page, "trigger");
    const field = page.getByRole("textbox", { name: "Workflow name" });
    const switcher = page.getByTestId("workflow-switcher");

    // By mouse.
    const r0 = await revision(page);
    await switcher.click();
    await page.getByTestId("workflow-rename").click();
    await expect(field).toBeFocused();
    await field.fill("Paid orders");
    await field.press("Enter");
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${r0 + 1}`);
    await expect(switcher).toContainText("Paid orders");
    await expect(page.getByTestId("step-inspector")).toHaveAttribute("data-step", "trigger");

    // By keyboard: Rename is the menu's last item. The menu opens on its first item (the current workflow).
    await switcher.focus();
    await page.keyboard.press("Enter");
    const firstItem = page.getByRole("menu").getByRole("menuitemradio").first();
    await expect(firstItem).toBeFocused();
    // A pointer resting over the menu (here, on the first item) gets mousemoves with no movement from Chrome when the menu
    // opens or animates in; those must not take the keyboard's place (the CI flake: End reached Rename, then a stationary
    // move highlighted the item under the pointer). Park the pointer there, press End, then send such a move.
    const firstBox = (await firstItem.boundingBox())!;
    await page.mouse.move(firstBox.x + firstBox.width / 2, firstBox.y + firstBox.height / 2);
    await expect(firstItem).toBeFocused();
    await page.keyboard.press("End");
    await expect(page.getByTestId("workflow-rename")).toBeFocused();
    await page.mouse.move(firstBox.x + firstBox.width / 2, firstBox.y + firstBox.height / 2);
    await expect(page.getByTestId("workflow-rename")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(field).toBeFocused();
    await field.fill("Refunds");
    await field.press("Enter");
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${r0 + 2}`);
    await expect(switcher).toContainText("Refunds");
    await expect(switcher).toBeFocused();
  });

  test("a workflow that doesn't exist says so and offers one that does", async ({ page }) => {
    await signIn(page, "alice@example.com", "password12345");
    await page.goto("/p/acme-saas/workflows/wf-gone");
    await expect(page.getByTestId("workflows-page")).toHaveAttribute("data-state", "missing", { timeout: 15_000 });
    await expect(page.getByText("This workflow doesn't exist.")).toBeVisible();
  });

  test("a viewer sees the lock and can't rename a step", async ({ page }) => {
    await signIn(page, "viewer@example.com", "viewerpass123");
    await page.goto("/p/acme-saas/workflows/wf-billing");
    await expect(page.getByTestId("workflows-page")).toHaveAttribute("data-workflow", "wf-billing", { timeout: 15_000 });
    await expect(page.getByTestId("workflow-read-only")).toContainText("Viewers can't change this project.");
    const card = page.getByTestId("canvas-node-node-pick");
    await expect(card).toBeVisible();
    await card.locator("[data-slot=step-name]").dblclick();
    await card.press("F2");
    await expect(page.getByRole("textbox", { name: "Step name" })).toHaveCount(0);

    // Story 9.4: the switcher's Rename workflow is there, disabled with the reason.
    await page.getByTestId("workflow-switcher").click();
    const rename = page.getByTestId("workflow-rename");
    await expect(rename).toHaveAttribute("aria-disabled", "true");
    await expect(rename).toContainText("Viewers can't change this project.");
  });
});
