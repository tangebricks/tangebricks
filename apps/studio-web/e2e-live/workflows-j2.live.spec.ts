// Story 9.13, live: J2 end to end on a deployed Studio. FOR A THROWAWAY STACK ONLY: it signs up a new owner and makes a
// project, a table and workflows, and it never cleans up. Point it at a temporary deploy that is torn down afterwards
// (px-tangebricks-test-<8hex>-studio) or at the local e2e stack, never at a Studio anyone uses. A new owner:
//  1. makes a new workflow, which opens on 'Choose a trigger';
//  2. picks the event a brick declares (Entity Record Created, from a table made on Data) and binds it to that table;
//  3. adds an If at the trigger's '+' whose field is the trigger's record.status, picked from 'Data from earlier steps'
//     (the path the trigger's output has at run time);
//  4. adds Send message at the If's yes '+' from the picker: its brick is off, so the turn-on sheet opens, and confirming
//     turns the brick on and adds the step in one revision; its Send to is an address and its Message text with the
//     record's status as a pill;
//  5. runs Test with a sample payload: it passes, every dot is green, Send message is Not sent and its Test tab shows
//     the message that would be sent; the run reports nothing sent for real;
//  6. renames the workflow from the switcher (keyboard) in one revision, and one Ctrl+Z restores the name;
//  7. builds a second workflow with the keyboard only;
//  8. runs axe over the canvas page with the inspector, the picker, the Test popover and the runs drawer open.
// Every one-revision claim is checked against the server (its revision and that revision's ops), and the walk ends with
// the server's revision equal to the sum of the expected steps, so a stray extra revision anywhere fails it.
// Runs only when STUDIO_LIVE_URL is set:
//
//   STUDIO_LIVE_URL=<url> npx playwright test --project=live apps/studio-web/e2e-live/workflows-j2.live.spec.ts
//
// Set STUDIO_LIVE_RESULT to a file path to have the run's observations written there as JSON (the host is not in it).
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { newProject } from "../e2e/shell-helpers.ts";
import { measureTells } from "../e2e/tells.ts";
import { retryWhenUnreachable } from "./session-retry.ts";

const liveUrl = process.env.STUDIO_LIVE_URL;

test.skip(!liveUrl, "STUDIO_LIVE_URL is not set");
test.use({ baseURL: liveUrl, extraHTTPHeaders: {}, actionTimeout: 60_000 });

const LONG = { timeout: 30_000 };
const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

async function signUp(page: Page, name: string, email: string, query = "") {
  retryWhenUnreachable(page);
  await page.goto(`/${query}`);
  await expect(page.getByTestId("auth-screen")).toBeVisible(LONG);
  await page.getByTestId("auth-tab-signup").click();
  await page.getByTestId("auth-name-input").fill(name);
  await page.getByTestId("auth-email-input").fill(email);
  await page.getByTestId("auth-password-input").fill(`pw-${randomBytes(12).toString("hex")}`);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible(LONG);
}

/** A call from the page itself, so the browser sends the session cookie and the app's own origin. */
async function call(page: Page, method: string, path: string): Promise<{ status: number; text: string }> {
  return page.evaluate(
    async ({ method, path }) => {
      const res = await fetch(path, { method });
      return { status: res.status, text: await res.text() };
    },
    { method, path },
  );
}

interface Workflow {
  id: string;
  name: string;
  trigger?: { kind: string } & Record<string, unknown>;
  nodes: Array<{ id: string; type: string; data?: Record<string, unknown> }>;
  edges: Array<{ source: string; sourceHandle?: string; target: string }>;
}

interface ServerState {
  revision: number;
  bricks: string[];
  workflows: Workflow[];
}

async function server(page: Page, project: string): Promise<ServerState> {
  const res = await call(page, "GET", `/api/projects/${project}`);
  expect(res.status, res.text.slice(0, 300)).toBe(200);
  const body = JSON.parse(res.text) as { revision: number; state: { bricks: Array<{ id: string }>; workflows?: Workflow[] } };
  return { revision: body.revision, bricks: body.state.bricks.map((b) => b.id).sort(), workflows: body.state.workflows ?? [] };
}

async function opTypesOf(page: Page, project: string, revision: number): Promise<string[]> {
  const res = await call(page, "GET", `/api/projects/${project}/revisions?limit=1&beforeRevision=${revision + 1}`);
  expect(res.status, res.text.slice(0, 300)).toBe(200);
  const body = JSON.parse(res.text) as { revisions: Array<{ revision: number; ops: Array<{ type: string }> }> };
  const row = body.revisions[0];
  expect(row?.revision).toBe(revision);
  return (row?.ops ?? []).map((o) => o.type);
}

interface RevisionStep {
  what: string;
  revision: number;
  ops: string[];
}

test("J2 on the deployed Studio: event trigger, If on a trigger field, Send message turned on from the picker, a passing Test that sends nothing, one-step rename undo, keyboard only, axe", async ({
  page,
}) => {
  test.setTimeout(1_500_000);
  const started = Date.now();
  const suffix = randomBytes(4).toString("hex");
  const project = `j2-${suffix}`;
  const result: Record<string, unknown> = { project: "j2-<suffix>" };
  const steps: RevisionStep[] = [];
  const axeRuns: Array<{ where: string; seriousOrCritical: string[] }> = [];
  let tellsRuns = 0;
  let expected = 0;

  /**
   * One user action is exactly one revision: the chip and the server both reach the next revision, and that revision's
   * ops include `ops` (in any order). The running total is checked against the server at the end.
   */
  const oneRevision = async (what: string, ops: string[]): Promise<RevisionStep> => {
    expected += 1;
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${expected}`, LONG);
    await expect.poll(async () => (await server(page, project)).revision, LONG).toBe(expected);
    const types = await opTypesOf(page, project, expected);
    expect(types, what).toEqual(expect.arrayContaining(ops));
    const step = { what, revision: expected, ops: types };
    steps.push(step);
    return step;
  };

  const axe = async (where: string, scope: string) => {
    await page.mouse.move(0, 0);
    const run = await new AxeBuilder({ page }).include(scope).withTags(AXE_TAGS).analyze();
    const serious = run.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
    expect(
      serious.map((v) => v.id),
      `axe on ${where}: ${JSON.stringify(serious.map((v) => v.nodes.map((n) => [n.target, n.failureSummary])))}`,
    ).toEqual([]);
    axeRuns.push({ where, seriousOrCritical: serious.map((v) => v.id) });
  };

  const tells = async (where: string, scope: string) => {
    expect(await measureTells(page, scope), `tells on ${where}`).toEqual([]);
    tellsRuns += 1;
  };

  await signUp(page, "Owner", `j2-${suffix}@example.com`, `?newProject=${project}`);
  await newProject(page);
  await expect(page.getByTestId("project-switcher")).toHaveAttribute("data-project", project, LONG);
  await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r0", LONG);
  expect((await server(page, project)).revision).toBe(0);
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });

  await test.step("a table, so a brick declares an event: Data's New table turns on the Data tables brick in one revision", async () => {
    await page.getByTestId("sidebar-item-data").click();
    await expect(page.getByTestId("view-data")).toBeVisible(LONG);
    await page.getByTestId("data-new-table").click();
    const sheet = page.locator("[data-slot=sheet]");
    await expect(sheet.getByTestId("new-table-sheet")).toHaveCount(1);
    await sheet.getByTestId("new-table-name").fill("wallets");
    await sheet.getByTestId("new-table-field-name").fill("status");
    await sheet.getByTestId("new-table-create").click();
    await expect(sheet).toHaveCount(0, LONG);
    await expect(page.getByTestId("entity-list-item-wallets")).toBeVisible(LONG);
    await oneRevision("New table wallets (status)", ["add_entity"]);
    const s = await server(page, project);
    expect(s.bricks).toContain("dynamic-entities");
    expect(s.bricks).not.toContain("omnichannel-outbound");
    result.table = { name: "wallets", fields: ["status"], bricksOn: s.bricks };
  });

  const wf = "wf-workflow-1";
  const trigger = page.getByTestId("canvas-node-trigger");
  const ifId = "node-if-2";
  const sendId = "node-omnichannel-outbound-send-message-3";
  const ifStep = page.getByTestId(`canvas-node-${ifId}`);
  const send = page.getByTestId(`canvas-node-${sendId}`);
  const inspector = page.locator("[data-slot=inspector]");
  const settingOf = (key: string) => page.getByTestId("step-inspector").locator(`[data-setting="${key}"]`);
  const save = async () => {
    await inspector.getByRole("button", { name: "Save", exact: true }).click();
    await expect(inspector.getByRole("button", { name: "Save", exact: true })).toHaveCount(0, LONG);
  };
  const closeInspector = async () => {
    await inspector.focus();
    await page.keyboard.press("Escape");
    await expect(inspector).toHaveCount(0, LONG);
  };
  const fit = async () => {
    await page.getByTestId("workflow-fit-button").click();
  };

  await test.step("1. a new workflow opens on 'Choose a trigger', in one revision", async () => {
    await page.getByTestId("sidebar-item-workflows").click();
    await expect(page.getByTestId("workflows-page")).toHaveAttribute("data-state", "empty", LONG);
    await page.getByTestId("workflows-empty").getByRole("button", { name: "New workflow" }).click();
    await expect(page.getByTestId("workflow-switcher")).toHaveAttribute("data-current", wf, LONG);
    await oneRevision("New workflow", ["add_workflow"]);
    const card = page.getByTestId("choose-a-trigger");
    await expect(card.getByRole("heading", { name: "Choose a trigger" })).toBeVisible();
    await expect(card.getByRole("list", { name: "Trigger kinds" }).getByRole("button")).toHaveCount(5);
    await axe("Choose a trigger", "[data-testid=choose-a-trigger]");
    const s = await server(page, project);
    result.newWorkflow = { id: wf, name: s.workflows.find((w) => w.id === wf)?.name ?? null, chooseATriggerKinds: 5 };
  });

  await test.step("2. the event the Data tables brick declares, bound to wallets", async () => {
    const card = page.getByTestId("choose-a-trigger");
    await card.getByTestId("trigger-chooser-kind-event").click();
    const events = card.getByRole("list", { name: "Events" }).getByRole("button");
    await expect(events).toHaveCount(1);
    await card.getByTestId("trigger-chooser-choice-dynamic-entities.record_created").click();
    await expect(trigger).toBeVisible(LONG);
    await expect(page.getByTestId("workflow-trigger-tag")).toHaveText("Event trigger");
    await oneRevision("Event trigger: Entity Record Created", ["set_workflow_trigger"]);

    await trigger.click();
    await expect(page.getByTestId("step-inspector")).toHaveAttribute("data-step", "trigger");
    await settingOf("entity").getByRole("combobox").click();
    await page.getByRole("option", { name: "wallets", exact: true }).click();
    await expect(page.getByTestId("dynamic-port-out-col-status")).toHaveText("status: string");
    await save();
    await oneRevision("Trigger bound to wallets", ["update_node"]);
    const s = await server(page, project);
    const node = s.workflows.find((w) => w.id === wf)?.nodes.find((n) => n.id === "trigger");
    expect(node?.type).toBe("dynamic-entities.record_created");
    result.trigger = { kind: "event", event: node?.type ?? null, eventsOffered: 1, entity: "wallets", tag: "Event trigger" };
    await closeInspector();
  });

  await test.step("3. an If at the trigger's '+', its field the trigger's status from 'Data from earlier steps'", async () => {
    await fit();
    await page.getByTestId("step-add-trigger-out").click();
    const picker = page.getByTestId("step-picker");
    await picker.getByTestId("step-picker-search").fill("if condition");
    await picker.getByTestId("step-picker-item-core.if").click();
    await expect(picker).toHaveCount(0, LONG);
    await expect(ifStep).toBeVisible(LONG);
    await expect(page.getByTestId(`rf__edge-e-trigger-out-${ifId}-in`)).toHaveCount(1);
    await oneRevision("Add If after the trigger", ["add_node", "connect_edges"]);

    await ifStep.click();
    await expect(page.getByTestId("step-inspector")).toHaveAttribute("data-step", ifId);
    await settingOf("field").getByRole("button", { name: "Data from earlier steps" }).click();
    const tree = page.getByRole("tree", { name: "Upstream fields" });
    await expect(tree).toBeVisible();
    // The trigger is the only earlier step, and the first step's fields start open. The record is under `record`.
    await expect(tree.locator('[role="treeitem"][title="steps.trigger.output.status"]')).toHaveCount(0);
    await tree.locator('[role="treeitem"][title="steps.trigger.output.record.status"]').click();
    await expect(tree).toBeHidden();
    await expect(settingOf("field").locator("[data-slot=expression-pill]")).toHaveText(["status"]);
    await settingOf("value").getByRole("textbox").fill("low");
    await save();
    await oneRevision("If: status equals low", ["update_node"]);
    const s = await server(page, project);
    const data = s.workflows.find((w) => w.id === wf)?.nodes.find((n) => n.id === ifId)?.data ?? {};
    expect(data.field).toBe("{{steps.trigger.output.record.status}}");
    expect(data.value).toBe("low");
    result.if = { step: ifId, field: data.field, operator: data.operator ?? "eq (default)", value: data.value, pickedFrom: "Data from earlier steps" };
    await closeInspector();
  });

  await test.step("4. Send message from the picker at the If's yes: Turn on first, the sheet, one revision for brick and step", async () => {
    await fit();
    const plus = page.getByTestId(`step-add-${ifId}-true`);
    await plus.click();
    const picker = page.getByTestId("step-picker");
    await picker.getByTestId("step-picker-search").fill("send message");
    const row = picker.getByTestId("step-picker-item-omnichannel-outbound.send_message");
    await expect(row).toContainText("Turn on first");
    const rowText = (await row.innerText()).trim();
    await row.click();
    await expect(picker).toHaveCount(0);
    const sheet = page.getByTestId("brick-enable-sheet");
    await expect(sheet).toBeVisible(LONG);
    await expect(page.getByTestId("brick-enable-adds")).toContainText("Send Outbound Message");
    await expect(page.getByTestId("brick-enable-extra-step")).toHaveText(/^This also adds Send Outbound Message after .+: yes, in the same change\.$/);
    const extraStep = (await page.getByTestId("brick-enable-extra-step").innerText()).trim();
    await axe("Turn-on sheet from the picker", "[data-slot=sheet]");
    await page.getByTestId("brick-enable-confirm").click();
    await expect(sheet).toHaveCount(0, LONG);
    await expect(send).toBeVisible(LONG);
    await expect(send).toBeFocused(LONG);
    await expect(page.getByTestId(`rf__edge-e-${ifId}-true-${sendId}-in`)).toHaveCount(1);
    const step = await oneRevision("Turn on omnichannel-outbound and add Send message on yes", ["enable_brick", "add_node", "connect_edges"]);
    const s = await server(page, project);
    expect(s.bricks).toContain("omnichannel-outbound");
    const flow = s.workflows.find((w) => w.id === wf);
    expect(flow?.nodes.find((n) => n.id === sendId)?.type).toBe("omnichannel-outbound.send_message");
    expect(flow?.edges.some((e) => e.source === ifId && e.sourceHandle === "true" && e.target === sendId)).toBe(true);
    result.sendMessage = { step: sendId, pickerRow: rowText, sheetExtraStep: extraStep, revision: step.revision, ops: step.ops, bricksOnAfter: s.bricks };

    // Its message from its settings: Send to as text, Message as text with the record's status picked as a pill.
    await send.click();
    await expect(page.getByTestId("step-inspector")).toHaveAttribute("data-step", sendId);
    await settingOf("to").locator("[data-slot=expression-editor]").fill("priya@example.com");
    await settingOf("body").locator("[data-slot=expression-editor]").fill("Your wallet is ");
    await settingOf("body").getByRole("button", { name: "Data from earlier steps" }).click();
    const tree = page.getByRole("tree", { name: "Upstream fields" });
    await expect(tree).toBeVisible();
    const leaf = tree.locator('[role="treeitem"][title="steps.trigger.output.record.status"]');
    // Earlier steps: the If first, open; the trigger closed. Open the trigger's group for the record's status.
    await expect(tree.getByRole("treeitem", { name: "If Condition" })).toHaveAttribute("aria-expanded", "true");
    const triggerGroup = tree.getByRole("treeitem", { name: "Entity Record Created" });
    await expect(triggerGroup).toHaveAttribute("aria-expanded", "false");
    await triggerGroup.click();
    await leaf.click();
    await expect(tree).toBeHidden();
    await expect(settingOf("body").locator("[data-slot=expression-pill]")).toHaveText(["status"]);
    await save();
    await oneRevision("Send message: Send to and Message", ["update_node"]);
    const saved = (await server(page, project)).workflows.find((w) => w.id === wf)?.nodes.find((n) => n.id === sendId)?.data ?? {};
    expect(saved.to).toBe("priya@example.com");
    expect(saved.body).toBe("Your wallet is {{steps.trigger.output.record.status}}");
    result.sendMessage = { ...(result.sendMessage as object), to: saved.to, body: saved.body };
    await closeInspector();
  });

  await test.step("5. Test passes with a sample payload: dots green, Not sent, the message that would be sent; nothing sent", async () => {
    // The table's record, as Entity Record Created gets it: the message comes from Send message's settings.
    const payload = { status: "low" };
    await page.getByTestId("workflow-test-button").click();
    const popover = page.getByTestId("workflow-test");
    await expect(popover).toBeVisible();
    await popover.getByTestId("workflow-test-payload").fill(JSON.stringify(payload));
    const response = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname.endsWith(`/workflows/${wf}/runs`));
    await popover.getByTestId("workflow-test-run").click();
    const res = await response;
    const run = (await res.json()) as { mode?: string; notSent?: string[]; sentForReal?: string[]; notRun?: string[]; stepErrors?: unknown };
    // On a failure, say what the server answered (status and body), so a run that never started is told apart.
    expect(res.status(), JSON.stringify(run).slice(0, 600)).toBe(200);
    expect(run.mode, JSON.stringify(run).slice(0, 600)).toBe("test");
    expect(run.sentForReal).toEqual([]);
    expect(run.notSent, JSON.stringify(run.stepErrors ?? {})).toEqual([sendId]);
    const verdict = popover.getByTestId("workflow-test-result");
    await expect(verdict).toHaveAttribute("data-passed", "true", LONG);
    await expect(popover.getByTestId(`workflow-test-not-sent-${sendId}`)).toBeVisible();
    await expect(popover.getByTestId("workflow-test-sent-for-real")).toHaveCount(0);
    for (const id of ["trigger", ifId, sendId]) {
      await expect(page.getByTestId(`node-telemetry-badge-${id}`)).toHaveAttribute("data-status", "succeeded");
      await expect(page.getByTestId(`node-telemetry-badge-${id}`).locator("[data-slot=status-dot]")).toHaveAttribute("data-status", "ok");
    }
    await expect(page.getByTestId(`node-test-mark-${sendId}`)).toHaveAttribute("data-mark", "not_sent");
    await expect(page.getByTestId(`node-test-mark-${sendId}`)).toHaveText("Not sent");
    await axe("Test popover with a passing result", "[data-testid=workflow-test]");
    await page.keyboard.press("Escape");
    await expect(popover).toHaveCount(0);

    await send.click();
    await inspector.getByRole("tab", { name: "Test" }).click();
    await expect(page.getByTestId("test-step-not-sent")).toHaveText("Not sent");
    await expect(page.getByTestId("test-step-would-do")).toContainText("priya@example.com");
    const table = page.getByTestId("test-step-output-table");
    await expect(table).toContainText("priya@example.com");
    await expect(table).toContainText("Your wallet is low");
    const wouldDo = (await page.getByTestId("test-step-would-do").innerText()).trim();
    await axe("Send message's Test tab", "[data-slot=inspector]");
    await tells("Send message's Test tab", "[data-testid=inspector-test-step-panel]");
    // A test is not a change: the revision has not moved.
    expect((await server(page, project)).revision).toBe(expected);
    result.test = {
      payload,
      passed: true,
      mode: run.mode,
      notSent: run.notSent,
      sentForReal: run.sentForReal,
      notRun: run.notRun ?? [],
      dots: { trigger: "ok", [ifId]: "ok", [sendId]: "ok" },
      sendMark: "Not sent",
      wouldDo,
    };
    await closeInspector();
  });

  await test.step("6. rename the workflow from the switcher with the keyboard: one revision; one Ctrl+Z restores it", async () => {
    const before = (await server(page, project)).workflows.find((w) => w.id === wf)?.name ?? "";
    expect(before).not.toBe("");
    const switcher = page.getByTestId("workflow-switcher");
    // A rename keeps the workflow's id, so the URL does not move. (A workflow made from the empty page is shown at
    // /p/<project>/workflows, without its id.)
    const pathBefore = new URL(page.url()).pathname;
    await switcher.focus();
    await page.keyboard.press("Enter");
    const rename = page.getByTestId("workflow-rename");
    await expect(rename).toBeVisible();
    await page.keyboard.press("End");
    await expect(rename).toBeFocused();
    await page.keyboard.press("Enter");
    const field = page.getByRole("textbox", { name: "Workflow name" });
    await expect(field).toBeFocused();
    await expect(field).toHaveValue(before);
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("Low balance alert");
    await page.keyboard.press("Enter");
    await expect(switcher).toContainText("Low balance alert", LONG);
    await expect(switcher).toHaveAttribute("data-current", wf);
    const renamed = await oneRevision("Rename the workflow", ["rename_workflow"]);
    expect(renamed.ops).toEqual(["rename_workflow"]);
    expect((await server(page, project)).workflows.find((w) => w.id === wf)?.name).toBe("Low balance alert");
    expect(new URL(page.url()).pathname).toBe(pathBefore);

    await expect(switcher).toBeFocused();
    await page.keyboard.press("ControlOrMeta+z");
    await expect(switcher).toContainText(before, LONG);
    const undone = await oneRevision("Undo the rename (one Ctrl+Z)", ["rename_workflow"]);
    expect(undone.ops).toEqual(["rename_workflow"]);
    const s = await server(page, project);
    const flow = s.workflows.find((w) => w.id === wf);
    expect(flow?.name).toBe(before);
    expect(flow?.nodes.map((n) => n.id).sort()).toEqual([ifId, sendId, "trigger"].sort());
    result.rename = {
      from: before,
      to: "Low balance alert",
      renameRevision: renamed.revision,
      renameOps: renamed.ops,
      undoRevision: undone.revision,
      undoOps: undone.ops,
      nameAfterUndo: flow?.name ?? null,
      stepsKept: true,
      byKeyboard: true,
    };
  });

  await test.step("7. the keyboard-only path: a second workflow built, inspected, Connect to… opened, a step deleted and restored, and the view fitted", async () => {
    const keys: string[] = [];
    const press = async (key: string) => {
      keys.push(key);
      await page.keyboard.press(key);
    };
    const type = async (text: string) => {
      keys.push(`type "${text}"`);
      await page.keyboard.type(text);
    };
    // The one starting point: focus on the switcher, as a Tab from the top bar would leave it. Every action after it is
    // a key.
    const switcher = page.getByTestId("workflow-switcher");
    await switcher.focus();
    await press("Enter");
    await expect(page.getByTestId("workflow-new")).toBeVisible();
    await press("End");
    await press("ArrowUp");
    await expect(page.getByTestId("workflow-new")).toBeFocused();
    await press("Enter");
    const wf2 = "wf-workflow-2";
    await expect(switcher).toHaveAttribute("data-current", wf2, LONG);
    await oneRevision("Keyboard: New workflow", ["add_workflow"]);
    // New workflow leaves focus on the switcher; Tab goes through the header (trigger tag, Runs, More, Test) and then the
    // 'Choose a trigger' kinds in order.
    await expect(switcher).toBeFocused();
    await expect(page.getByTestId("choose-a-trigger")).toBeVisible();
    for (const next of ["workflow-trigger-tag", "workflow-runs-button", "workflow-more-button", "workflow-test-button"]) {
      await press("Tab");
      await expect(page.getByTestId(next)).toBeFocused();
    }
    for (const next of ["manual", "webhook"]) {
      await press("Tab");
      await expect(page.getByTestId("choose-a-trigger").getByTestId(`trigger-chooser-kind-${next}`)).toBeFocused();
    }
    await press("Enter");
    await expect(trigger).toBeVisible(LONG);
    await oneRevision("Keyboard: webhook trigger", ["set_workflow_trigger"]);

    // Choosing the trigger leaves focus on the page; Tab reaches the trigger's card, then its '+'.
    await press("Tab");
    await expect(trigger).toBeFocused(LONG);
    await press("Tab");
    await expect(page.getByTestId("step-add-trigger-out")).toBeFocused();
    await press("Enter");
    const picker = page.getByTestId("step-picker");
    await expect(picker.getByTestId("step-picker-search")).toBeFocused();
    await type("if condition");
    await press("Enter");
    await expect(picker).toHaveCount(0, LONG);
    await expect(ifStep).toBeFocused(LONG);
    await oneRevision("Keyboard: If at the trigger's +", ["add_node", "connect_edges"]);
    await press("Tab");
    await press("Tab");
    await expect(page.getByTestId(`step-add-${ifId}-true`)).toBeFocused();
    await press("Enter");
    await expect(picker.getByTestId("step-picker-search")).toBeFocused();
    await type("send message");
    await expect(picker.getByTestId("step-picker-item-omnichannel-outbound.send_message")).not.toContainText("Turn on first");
    await press("Enter");
    await expect(picker).toHaveCount(0, LONG);
    await expect(send).toBeFocused(LONG);
    await expect(page.getByTestId(`rf__edge-e-${ifId}-true-${sendId}-in`)).toHaveCount(1);
    await oneRevision("Keyboard: Send message at the If's yes (its brick is on now)", ["add_node", "connect_edges"]);

    // Enter opens the inspector on the focused step; Escape closes it.
    await press("Enter");
    await expect(inspector).toBeFocused();
    await expect(page.getByTestId("step-inspector")).toHaveAttribute("data-step", sendId);
    await press("Escape");
    await expect(inspector).toHaveCount(0, LONG);
    await expect(send).toBeFocused();

    // Delete removes Send message with the undo toast; one Ctrl+Z brings it back.
    await press("Delete");
    await expect(send).toHaveCount(0, LONG);
    const toast = page.getByTestId("canvas-undo-toast");
    await expect(toast).toContainText(/^Deleted /);
    await oneRevision("Keyboard: Delete Send message", ["remove_node"]);
    await press("ControlOrMeta+z");
    await expect(send).toBeVisible(LONG);
    await oneRevision("Keyboard: Ctrl+Z restores it", ["add_node"]);

    // The restore leaves focus on the page; Tab reaches the restored step, its '+', then the zoom cluster: zoom out
    // twice, and F fits the view again.
    const level = page.getByTestId("canvas-zoom-level");
    for (const next of [`canvas-node-${sendId}`, `step-add-${sendId}-out`, "canvas-zoom-out"]) {
      await press("Tab");
      await expect(page.getByTestId(next)).toBeFocused();
    }
    await press("Enter");
    await press("Enter");
    const zoomedOut = (await level.textContent()) ?? "";
    await press("f");
    await expect(level).not.toHaveText(zoomedOut);
    const fitted = (await level.textContent()) ?? "";

    // Shift+Tab back to Send message, ArrowUp to the If; C opens 'Connect to…'; Escape closes it with nothing changed.
    for (const next of [`step-add-${sendId}-out`, `canvas-node-${sendId}`]) {
      await press("Shift+Tab");
      await expect(page.getByTestId(next)).toBeFocused();
    }
    await press("ArrowUp");
    await expect(ifStep).toBeFocused();
    await press("c");
    const connect = page.getByRole("dialog", { name: /^Connect .+ to…$/ });
    await expect(connect).toBeVisible();
    await axe("Connect to… dialog", "[data-slot=dialog]");
    await press("Escape");
    await expect(connect).toHaveCount(0);
    const flow = (await server(page, project)).workflows.find((w) => w.id === wf2);
    expect(flow?.trigger?.kind).toBe("webhook");
    expect(flow?.nodes.map((n) => n.id).sort()).toEqual([ifId, sendId, "trigger"].sort());
    result.keyboardOnly = {
      workflow: wf2,
      keys,
      built: flow?.nodes.map((n) => n.type) ?? [],
      inspectorByEnter: true,
      connectToByC: true,
      deleteAndUndo: true,
      fitByF: { from: zoomedOut, to: fitted },
    };
  });

  await test.step("8. axe over the whole canvas page: inspector, step picker, Test popover and runs drawer open; tells on bar and cards", async () => {
    const page_ = "[data-testid=workflows-page]";
    await ifStep.focus();
    await page.keyboard.press("Enter");
    await expect(inspector).toBeFocused();
    await axe("Canvas page, inspector open", page_);
    await closeInspector();
    await fit();
    await page.getByTestId(`step-add-${sendId}-out`).click();
    await expect(page.getByTestId("step-picker")).toBeVisible();
    await axe("Canvas page, step picker open", page_);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("step-picker")).toHaveCount(0);
    await page.getByTestId("workflow-test-button").click();
    await expect(page.getByTestId("workflow-test")).toBeVisible();
    await axe("Canvas page, Test popover open", page_);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("workflow-test")).toHaveCount(0);
    await axe("Canvas page", page_);
    await tells("Workflow bar", "[data-testid=workflow-bar]");
    await tells("If card", `[data-testid=canvas-node-${ifId}]`);
    await tells("Send message card", `[data-testid=canvas-node-${sendId}]`);
    // Last, as it stays open: the runs drawer.
    await page.getByTestId("workflow-runs-button").click();
    await expect(page.getByTestId("runs-drawer")).toBeVisible(LONG);
    await axe("Canvas page, runs drawer open", page_);
    expect((await server(page, project)).revision).toBe(expected);
  });

  // No stray revision anywhere: the server's revision is the sum of the expected steps.
  const final = await server(page, project);
  expect(final.revision).toBe(expected);
  expect(steps.map((s) => s.revision)).toEqual(Array.from({ length: expected }, (_, i) => i + 1));
  result.revisions = { expected, server: final.revision, steps };
  result.axe = { runs: axeRuns.length, seriousOrCritical: axeRuns.flatMap((r) => r.seriousOrCritical), checks: axeRuns };
  result.tells = { runs: tellsRuns, findings: 0 };
  result.seconds = Math.round((Date.now() - started) / 1000);
  const resultPath = process.env.STUDIO_LIVE_RESULT;
  if (resultPath) writeFileSync(resultPath, `${JSON.stringify(result, null, 2)}\n`);
});
