// Story 9.3: the Workflows page's inspector replaces RightDock on the canvas. A selected step opens Settings (plain
// labels, pills from earlier steps with the raw toggle) and Test; edits stay pending with a count, Discard and Save;
// Save is one commit with the base revision; closing or leaving with edits asks "Discard changes?"; a colliding change
// shows the conflict card (Keep mine, Use latest); a viewer sees every field disabled with the reason; with the
// workflow selected, its details show.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioApp } from "../src/App.tsx";
import { MINIMAP_MIN_CANVAS_WIDTH, showsMinimap } from "../src/components/WorkflowCanvasView.tsx";
import { INSPECTOR_COPY, choiceWord, humanizeSettingKey, settingCopy } from "../src/copy/inspector.ts";
import {
  changedKeys,
  conflictRows,
  emptyDraft,
  mergedData,
  saveOps,
  settingError,
  stepSettingFields,
  stepTakesSecret,
  stepSecretHandle,
  storedValue,
  upstreamSteps,
  validNewSettingKey,
} from "../src/pages/workflows/step-settings.ts";
import { useStudioStore, type StudioState } from "../src/store.ts";
import type { BlueprintState, WorkflowDefinition } from "../src/types.ts";

const lowBalance: WorkflowDefinition = {
  id: "wf-low",
  name: "Low balance alert",
  trigger: { kind: "event" },
  nodes: [
    { id: "n-trigger", type: "core.brick_event", label: "Wallet changed", data: { entity: "wallets", event: "wallets.record_created" } },
    { id: "n-if", type: "core.if", label: "If balance is low", data: { operator: "eq" } },
    { id: "n-send", type: "omnichannel-outbound.send_message", label: "Send message", data: { to: "", body: "" } },
  ],
  edges: [
    { id: "e1", source: "n-trigger", target: "n-if", sourceHandle: "out", targetHandle: "in" },
    { id: "e2", source: "n-if", target: "n-send", sourceHandle: "true", targetHandle: "in" },
  ],
};

const blueprint = (): BlueprintState => ({
  schemaVersion: 2,
  project: "acme-saas",
  identity: "core-auth",
  bricks: [{ id: "core-auth", config: {} }],
  entities: [
    {
      name: "wallets",
      workspaceScoped: true,
      fields: [
        { name: "owner", type: "string", required: true },
        { name: "balance", type: "integer", required: true },
      ],
    },
  ],
  workflows: [structuredClone(lowBalance)],
  secretRefs: [],
});

function signIn(role: "owner" | "viewer", extra: Record<string, unknown> = {}) {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
    activeProjectId: "acme-saas",
    projectState: blueprint(),
    currentRevision: 7,
    activeNav: "workflows",
    activeWorkflowId: "wf-low",
    selection: { kind: "node", id: "n-if", workflowId: "wf-low" },
    ...extra,
  });
}

const inspector = () => screen.getByTestId("step-inspector");
const setting = (key: string) => document.querySelector<HTMLElement>(`[data-setting="${key}"]`)!;
const editorOf = (key: string) => setting(key).querySelector<HTMLElement>("[data-slot=expression-editor]")!;
const footer = () => document.querySelector("[data-slot=inspector] footer");

function typeInto(editor: HTMLElement, text: string) {
  editor.textContent = text;
  fireEvent.input(editor);
}

describe("Step settings (story 9.3)", () => {
  it("gives settings plain labels and choices words", () => {
    const fields = stepSettingFields("core.if", { operator: { type: "enum", values: ["eq", "neq", "gt", "lt", "exists"], default: "eq" } }, {});
    expect(fields.map((f) => [f.key, f.label, f.kind])).toEqual([
      ["field", "Check this value", "expression"],
      ["value", "Value", "expression"],
      ["operator", "Condition", "choice"],
    ]);
    expect(fields[2]!.options!.find((o) => o.value === "lt")!.label).toBe("is less than");
    expect(humanizeSettingKey("intervalMinutes")).toBe("Interval minutes");
    expect(humanizeSettingKey("api_base_url")).toBe("Api base url");
    expect(settingCopy("core.mystery", "retryCount").label).toBe("Retry count");
    expect(choiceWord("operator", "gt")).toBe("is greater than");
    // A key the data holds that no definition names is a text setting; bookkeeping keys are not settings.
    const extra = stepSettingFields("core.noop", {}, { note: "hi", lastAuthor: "agent:x", entity: "wallets", _ui: 1 });
    expect(extra.map((f) => f.key)).toEqual(["note"]);
  });

  it("stores plain numbers as numbers and checks values in sentences", () => {
    expect(storedValue({ type: "integer", min: 1, max: 10, default: 1 }, "5")).toBe(5);
    expect(storedValue({ type: "integer", min: 1, max: 10, default: 1 }, "{{steps.a.output.n}}")).toBe("{{steps.a.output.n}}");
    expect(storedValue({ type: "string", default: "" }, "50")).toBe("50");
    expect(settingError({ type: "integer", min: 1, max: 10, default: 1 }, "11", {})).toBe("Enter a whole number from 1 to 10.");
    expect(settingError({ type: "integer", min: 1, max: 10, default: 1 }, "", {})).toBe(INSPECTOR_COPY.errors.required);
    expect(settingError({ type: "string", default: "" }, "{{steps.ghost.output.x}}", { a: ["x"] })).toBeTruthy();
    expect(settingError({ type: "string", default: "" }, "{{steps.a.output.x}}", { a: ["x"] })).toBeUndefined();
  });

  it("counts only edits that differ, and Save is one update_node plus the secret's binding when it changed", () => {
    const node = lowBalance.nodes[1]!;
    const defs = { operator: { type: "enum" as const, values: ["eq", "lt"], default: "eq" }, value: { type: "string" as const, default: "" } };
    const draft = { ...emptyDraft(node, "wf-low", 7), data: { operator: "eq", value: "50" } };
    expect(changedKeys(draft, node, defs, "")).toEqual(["value"]);
    expect(changedKeys({ ...draft, label: "If balance is low" }, node, defs, "")).toEqual(["value"]);
    expect(changedKeys({ ...draft, label: "Low?" }, node, defs, "")).toEqual(["__label__", "value"]);
    expect(mergedData(draft, node, defs)).toEqual({ operator: "eq", value: "50" });

    const ops = saveOps({ ...draft, secret: { kind: "saved", handle: "sec_bearer" } }, node, defs, "", 1);
    expect(ops.map((op) => op.type)).toEqual(["update_node", "bind_secret_ref"]);
    expect(ops[0]).toMatchObject({ workflowId: "wf-low", nodeId: "n-if", label: "If balance is low", data: { operator: "eq", value: "50" } });
    expect(ops[1]).toMatchObject({ targetKind: "connection", targetId: "n-if", ref: "sec_bearer" });
    // Story 14.33: an app step's settings that name a connection name the picked key, never a workspace's own connection.
    const app = (connectionRef: unknown) => ({ ...node, type: "int:slack.send", data: { ...node.data, connectionRef } });
    const picked = (step: ReturnType<typeof app>, data = {}) =>
      (saveOps({ ...draft, data, secret: { kind: "saved", handle: "sec_bearer" } }, step, {}, "", 1)[0]!.data as { connectionRef?: unknown }).connectionRef;
    expect(picked(app("sec_old"))).toBe("sec_bearer");
    expect(picked(app("sec_old"), { connectionRef: "sec_typed" })).toBe("sec_typed");
    expect(picked(app(undefined))).toBeUndefined();
    expect(picked(app({ scope: "workspace", app: "slack" }))).toEqual({ scope: "workspace", app: "slack" });
    const { connectionRef: _none, ...rest } = app(undefined).data as Record<string, unknown>;
    expect(picked({ ...app(undefined), data: { ...rest, connection: "sec_old" } } as never)).toBe("sec_bearer");
    // Another workflow has a step of this id: the key bound to the id is not used, so the settings name it.
    const shared = saveOps({ ...draft, data: {}, secret: { kind: "saved", handle: "sec_bearer" } }, app(undefined), {}, "", 1, "", true);
    expect(shared).toHaveLength(1);
    expect(shared[0]!.data).toMatchObject({ connectionRef: "sec_bearer" });
    // The same secret as bound already: no binding op.
    expect(saveOps({ ...draft, secret: { kind: "saved", handle: "sec_bearer" } }, node, defs, "sec_bearer", 1)).toHaveLength(1);
    // Clearing the table removes it from the data.
    const bound = lowBalance.nodes[0]!;
    expect(mergedData({ ...emptyDraft(bound, "wf-low", 7), data: { entity: null } }, bound, {})).toEqual({ event: "wallets.record_created" });
  });

  it("lists both versions of what differs for the conflict card, and the picker's tree from earlier steps", () => {
    expect(conflictRows("core.if", { data: { operator: "lt", value: "50" }, label: "Low?" }, { data: { operator: "gt", value: "50" }, label: "If" })).toEqual([
      { label: "Name", mine: "Low?", latest: "If" },
      { label: "Condition", mine: "lt", latest: "gt" },
    ]);
    const tree = upstreamSteps(
      [
        {
          node: lowBalance.nodes[0]!,
          label: "Wallet changed",
          type: "core.brick_event",
          role: "trigger",
          boundEntityName: "wallets",
          fields: [
            {
              nodeId: "n-trigger",
              nodeLabel: "Wallet changed",
              nodeType: "core.brick_event",
              fieldName: "balance",
              label: "balance",
              dataType: "number",
              expression: "{{steps.n-trigger.output.balance}}",
              sourceKind: "entity-column",
            },
          ],
        },
      ],
      () => undefined,
    );
    expect(tree).toEqual([{ id: "n-trigger", label: "Wallet changed", fields: [{ path: "steps.n-trigger.output.balance", label: "balance" }] }]);
    expect(validNewSettingKey("body", ["to"])).toBe(true);
    expect(validNewSettingKey("to", ["to"])).toBe(false);
    expect(validNewSettingKey("lastAuthor", [])).toBe(false);
    expect(stepTakesSecret("core.if")).toBe(false);
    expect(stepTakesSecret("core.http_request")).toBe(true);
    expect(stepTakesSecret("omnichannel-outbound.send_message")).toBe(true);
  });
});

describe("Step secrets (story 9.3 review)", () => {
  it("seals under a handle scoped by workflow and never one in use", () => {
    expect(stepSecretHandle("wf-low", "n-send", [])).toBe("sec_wf_low_n_send_key");
    expect(stepSecretHandle("wf-other", "n-send", [])).toBe("sec_wf_other_n_send_key");
    expect(stepSecretHandle("wf-low", "n-send", ["sec_wf_low_n_send_key", "sec_wf_low_n_send_key2"])).toBe("sec_wf_low_n_send_key3");
    const long = stepSecretHandle("wf-".padEnd(80, "a"), "node-".padEnd(80, "b"), []);
    expect(long.length).toBeLessThanOrEqual(64);
    expect(long.startsWith("sec_")).toBe(true);
  });

  it("choosing saved without a pick is not a change", () => {
    const node = { id: "n-send", type: "omnichannel-outbound.send_message", data: {} };
    const draft = { ...emptyDraft(node, "wf-low", 7), secret: { kind: "saved" as const, handle: "" } };
    expect(changedKeys(draft, node, {}, "sec_mail")).toEqual([]);
    expect(changedKeys({ ...draft, secret: { kind: "saved", handle: "sec_other" } }, node, {}, "sec_mail")).toEqual(["__secret__"]);
  });
});

describe("Workflows page inspector (story 9.3)", () => {
  let commitOps: ReturnType<typeof vi.fn<StudioState["commitOps"]>>;
  let resolvePendingConflict: ReturnType<typeof vi.fn<StudioState["resolvePendingConflict"]>>;

  beforeEach(() => {
    useStudioStore.getState().resetStore();
    commitOps = vi.fn<StudioState["commitOps"]>(async () => ({
      ok: true as const,
      state: useStudioStore.getState().projectState as BlueprintState,
      revision: 1,
    }));
    resolvePendingConflict = vi.fn<StudioState["resolvePendingConflict"]>(async () => ({ ok: true as const }));
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("replaces RightDock on the canvas: a step opens Settings with plain labels, Test holds the test panel", () => {
    signIn("owner");
    render(<StudioApp />);
    expect(screen.queryByTestId("right-dock")).toBeNull();
    expect(screen.queryByTestId("right-dock-collapsed")).toBeNull();
    const panel = document.querySelector<HTMLElement>("[data-slot=inspector]")!;
    expect(within(panel).getByText("Step · Logic")).toBeTruthy();
    expect(within(panel).getByRole("heading", { name: "If balance is low" })).toBeTruthy();
    expect(within(panel).getByRole("tab", { name: "Settings" }).getAttribute("aria-selected")).toBe("true");
    for (const label of ["Name", "Check this value", "Condition", "Value"]) expect(within(inspector()).getByText(label)).toBeTruthy();
    // core logic takes no secret; the If's outputs are labelled.
    expect(screen.queryByTestId("inspector-node-secret-binding")).toBeNull();
    expect(screen.getByTestId("step-output-true").textContent).toBe("yes");
    expect(screen.getByTestId("step-output-false").textContent).toBe("no");
    expect(screen.getByTestId("inspector-node-id").textContent).toBe("n-if");

    fireEvent.click(within(panel).getByRole("tab", { name: "Test" }));
    expect(within(panel).getByTestId("inspector-test-step-panel")).toBeTruthy();
  });

  it("inserts a pill from earlier steps, counts the edits, and Save is one commit on the edits' base revision", async () => {
    signIn("owner");
    useStudioStore.setState({ commitOps });
    render(<StudioApp />);
    expect(footer()).toBeNull();

    // Data from earlier steps: the trigger's table columns, as a tree; Enter on a field inserts its pill.
    fireEvent.click(within(setting("field")).getByRole("button", { name: "Data from earlier steps" }));
    const tree = await screen.findByRole("tree", { name: "Upstream fields" });
    fireEvent.click(within(tree).getByRole("treeitem", { name: "balance" }));
    const pill = editorOf("field").querySelector("[data-slot=expression-pill]")!;
    expect(pill.textContent).toBe("balance");
    expect(pill.getAttribute("data-raw")).toBe("{{steps.n-trigger.output.balance}}");
    expect(footer()!.textContent).toContain("1 unsaved field");

    // The raw toggle shows the text and back, losing nothing.
    fireEvent.click(within(setting("field")).getByRole("button", { name: "Edit as text" }));
    expect((setting("field").querySelector("input") as HTMLInputElement).value).toBe("{{steps.n-trigger.output.balance}}");
    fireEvent.click(within(setting("field")).getByRole("button", { name: "Show as pills" }));
    expect(editorOf("field").querySelector("[data-slot=expression-pill]")).not.toBeNull();

    act(() => useStudioStore.setState({ currentRevision: 8 }));
    typeInto(editorOf("value"), "50");
    expect(footer()!.textContent).toContain("2 unsaved fields");
    // The store's dirty target mirrors the edits (and their base), for conflict detection.
    expect(useStudioStore.getState().dirtyTarget).toMatchObject({ kind: "node", id: "n-if", baseRevision: 7, draftData: { value: "50" } });

    fireEvent.click(within(footer() as HTMLElement).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(commitOps).toHaveBeenCalledTimes(1));
    const [ops, summary, options] = commitOps.mock.calls[0]!;
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({
      type: "update_node",
      workflowId: "wf-low",
      nodeId: "n-if",
      label: "If balance is low",
      data: { operator: "eq", field: "{{steps.n-trigger.output.balance}}", value: "50" },
    });
    expect(summary).toBe("Update step If balance is low");
    expect(options).toEqual({ baseRevision: 7 });
    await waitFor(() => expect(footer()).toBeNull());
  });

  it("Discard drops the edits without a commit; closing with edits asks Discard changes? first", async () => {
    signIn("owner");
    useStudioStore.setState({ commitOps });
    render(<StudioApp />);
    typeInto(editorOf("value"), "50");
    fireEvent.click(within(footer() as HTMLElement).getByRole("button", { name: "Discard" }));
    expect(footer()).toBeNull();
    expect(editorOf("value").textContent).toBe("");
    expect(useStudioStore.getState().dirtyTarget).toBeNull();

    typeInto(editorOf("value"), "60");
    fireEvent.click(screen.getByRole("button", { name: "Close the inspector" }));
    const dialog = await screen.findByRole("dialog", { name: "Discard changes?" });
    expect(dialog.textContent).toContain("Discard changes?");
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(footer()!.textContent).toContain("1 unsaved field");

    fireEvent.click(screen.getByRole("button", { name: "Close the inspector" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Discard changes?" })).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(useStudioStore.getState().selection).toBeNull());
    expect(commitOps).not.toHaveBeenCalled();
  });

  it("selecting another step with edits asks first; Discard changes goes on to it", async () => {
    signIn("owner");
    render(<StudioApp />);
    typeInto(editorOf("value"), "50");
    act(() => useStudioStore.getState().selectItem({ kind: "node", id: "n-send", workflowId: "wf-low" }));
    const dialog = await screen.findByRole("dialog", { name: "Discard changes?" });
    expect(dialog.textContent).toContain("1 unsaved field on If balance is low will be lost.");
    // The selection stays on the edited step until the user decides.
    expect(useStudioStore.getState().selection).toMatchObject({ id: "n-if" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(useStudioStore.getState().selection).toMatchObject({ id: "n-send" }));
    expect(within(inspector()).getByText("Send to")).toBeTruthy();
    expect(within(inspector()).getByText("Message")).toBeTruthy();
    // A brick action takes a secret.
    expect(screen.getByTestId("inspector-node-secret-binding")).toBeTruthy();
  });

  it("shows the conflict card for a colliding change: Keep mine saves the edits on the latest version, Use latest takes it", async () => {
    signIn("owner");
    useStudioStore.setState({ resolvePendingConflict, commitOps });
    render(<StudioApp />);
    typeInto(editorOf("value"), "50");
    // The latest version (r8): the other author changed the condition and value, and filled in the field.
    const latest = blueprint();
    latest.workflows[0]!.nodes[1]!.data = { operator: "gt", value: "100", field: "{{steps.n-trigger.output.balance}}" };
    act(() =>
      useStudioStore.setState({
        pendingConflict: {
          targetKind: "node",
          targetId: "n-if",
          workflowId: "wf-low",
          baseRevision: 7,
          conflictingRevision: 8,
          conflictingAuthor: { type: "agent", id: "mcp_1", client: "claude-code" },
          mineData: { operator: "eq", value: "50" },
          aiData: { operator: "gt", value: "100", field: "{{steps.n-trigger.output.balance}}" },
          aiState: latest,
        },
      }),
    );
    const card = document.querySelector<HTMLElement>("[data-slot=conflict-card]")!;
    expect(card.textContent).toContain("claude-code changed this step while you were editing it.");
    expect([...card.querySelectorAll("[data-slot=conflict-row]")].map((r) => r.textContent)).toEqual([
      "Check this valueNot set{{steps.n-trigger.output.balance}}",
      "Conditioneqgt",
      "Value50100",
    ]);
    // Save waits for the choice.
    expect(
      within(footer() as HTMLElement)
        .getByRole("button", { name: "Save" })
        .getAttribute("aria-disabled"),
    ).toBe("true");

    // Keep mine is the Inspector's own Save, on the conflicting revision and the latest version: the draft's value
    // goes on top, the fields it did not touch stay as the other author left them.
    fireEvent.click(within(card).getByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(commitOps).toHaveBeenCalledTimes(1));
    expect(resolvePendingConflict).not.toHaveBeenCalled();
    const [ops, , options] = commitOps.mock.calls[0]!;
    expect(options).toEqual({ baseRevision: 8 });
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ type: "update_node", nodeId: "n-if", data: { operator: "gt", value: "50", field: "{{steps.n-trigger.output.balance}}" } });
    await waitFor(() => expect(footer()).toBeNull());
    expect(useStudioStore.getState().pendingConflict).toBeNull();

    typeInto(editorOf("value"), "70");
    act(() =>
      useStudioStore.setState({
        pendingConflict: {
          targetKind: "node",
          targetId: "n-if",
          baseRevision: 8,
          conflictingRevision: 9,
          conflictingAuthor: { type: "human", id: "usr_1" },
          mineData: { value: "70" },
          aiData: { value: "80" },
          aiState: blueprint(),
        },
      }),
    );
    const again = document.querySelector<HTMLElement>("[data-slot=conflict-card]")!;
    expect(again.textContent).toContain("You, in another tab, changed this step");
    fireEvent.click(within(again).getByRole("button", { name: "Use latest" }));
    await waitFor(() => expect(resolvePendingConflict).toHaveBeenLastCalledWith("ai"));
  });

  it("a viewer sees every field disabled with the reason, and no Delete", () => {
    signIn("viewer");
    render(<StudioApp />);
    expect(editorOf("value").getAttribute("aria-disabled")).toBe("true");
    expect(within(inspector()).getAllByText(/Viewers can't change this project/).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: /More actions for/ })).toBeNull();
    expect(footer()).toBeNull();
  });

  it("after a successful Save the step shows no conflict card, whichever revision raised it meanwhile", async () => {
    signIn("owner");
    const landed = (revision: number) => ({
      targetKind: "node" as const,
      targetId: "n-if",
      workflowId: "wf-low",
      baseRevision: 7,
      conflictingRevision: revision,
      conflictingAuthor: { type: "human" as const, id: "usr_1" },
      mineData: { operator: "eq", value: "50" },
      aiData: { operator: "eq", value: "50" },
      aiState: blueprint(),
    });
    // The live update of the save arrives before its response, while the edits are still pending.
    commitOps.mockImplementation(async () => {
      useStudioStore.setState({ pendingConflict: landed(8) });
      return { ok: true as const, state: blueprint(), revision: 8 };
    });
    useStudioStore.setState({ commitOps });
    render(<StudioApp />);
    typeInto(editorOf("value"), "50");
    fireEvent.click(within(footer() as HTMLElement).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(footer()).toBeNull());
    expect(useStudioStore.getState().pendingConflict).toBeNull();
    expect(document.querySelector("[data-slot=conflict-card]")).toBeNull();

    // Another revision (9) landing while this save became r10: the server took the save on top of it, so there is
    // nothing left to keep and no Keep mine that could undo r9.
    commitOps.mockImplementation(async () => {
      useStudioStore.setState({ pendingConflict: landed(9) });
      return { ok: true as const, state: blueprint(), revision: 10 };
    });
    typeInto(editorOf("value"), "60");
    fireEvent.click(within(footer() as HTMLElement).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(commitOps).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(footer()).toBeNull());
    expect(useStudioStore.getState().pendingConflict).toBeNull();
    expect(document.querySelector("[data-slot=conflict-card]")).toBeNull();
  });

  it("Discard drops a pending conflict card with the edits", () => {
    signIn("owner");
    render(<StudioApp />);
    typeInto(editorOf("value"), "50");
    act(() =>
      useStudioStore.setState({
        pendingConflict: {
          targetKind: "node",
          targetId: "n-if",
          workflowId: "wf-low",
          baseRevision: 7,
          conflictingRevision: 8,
          conflictingAuthor: { type: "human", id: "usr_2" },
          mineData: { value: "50" },
          aiData: { value: "80" },
          aiState: blueprint(),
        },
      }),
    );
    expect(document.querySelector("[data-slot=conflict-card]")).not.toBeNull();
    fireEvent.click(within(footer() as HTMLElement).getByRole("button", { name: "Discard" }));
    expect(footer()).toBeNull();
    expect(useStudioStore.getState().pendingConflict).toBeNull();
    expect(useStudioStore.getState().dirtyTarget).toBeNull();
    expect(document.querySelector("[data-slot=conflict-card]")).toBeNull();
  });

  it("leaving the page with edits asks first; Discard changes goes on and leaves no dirty step or conflict behind", async () => {
    signIn("owner");
    render(<StudioApp />);
    typeInto(editorOf("value"), "50");
    await waitFor(() => expect(useStudioStore.getState().dirtyTarget).toMatchObject({ kind: "node", id: "n-if" }));

    act(() => useStudioStore.getState().setActiveNav("bricks"));
    const dialog = await screen.findByRole("dialog", { name: "Discard changes?" });
    expect(useStudioStore.getState().activeNav).toBe("workflows");
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Discard changes?" })).toBeNull());
    expect(useStudioStore.getState().activeNav).toBe("workflows");
    expect(footer()).not.toBeNull();

    // A selection on another page asks too.
    act(() => useStudioStore.getState().selectItem({ kind: "brick", id: "core-auth" }, "bricks"));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Discard changes?" })).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(useStudioStore.getState().activeNav).toBe("bricks"));
    expect(useStudioStore.getState().selection).toMatchObject({ kind: "brick", id: "core-auth" });
    expect(useStudioStore.getState().dirtyTarget).toBeNull();
    expect(useStudioStore.getState().leaveGuard).toBeNull();
  });

  it("when the page goes away with edits (a project switch), no dirty step or conflict stays behind", async () => {
    signIn("owner");
    const { unmount } = render(<StudioApp />);
    typeInto(editorOf("value"), "50");
    await waitFor(() => expect(useStudioStore.getState().dirtyTarget).toMatchObject({ id: "n-if" }));
    act(() =>
      useStudioStore.setState({
        pendingConflict: {
          targetKind: "node",
          targetId: "n-if",
          workflowId: "wf-low",
          baseRevision: 7,
          conflictingRevision: 8,
          conflictingAuthor: { type: "human", id: "usr_2" },
          mineData: { value: "50" },
          aiData: { value: "80" },
          aiState: blueprint(),
        },
      }),
    );
    unmount();
    expect(useStudioStore.getState().dirtyTarget).toBeNull();
    expect(useStudioStore.getState().pendingConflict).toBeNull();
    expect(useStudioStore.getState().leaveGuard).toBeNull();
  });

  it("edits undone to nothing start again on the current revision, so Save does not hit a change already seen", async () => {
    signIn("owner");
    useStudioStore.setState({ commitOps });
    render(<StudioApp />);
    typeInto(editorOf("value"), "50");
    typeInto(editorOf("value"), "");
    expect(footer()).toBeNull();
    act(() => useStudioStore.setState({ currentRevision: 9 }));
    typeInto(editorOf("value"), "70");
    fireEvent.click(within(footer() as HTMLElement).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(commitOps).toHaveBeenCalledTimes(1));
    expect(commitOps.mock.calls[0]![2]).toEqual({ baseRevision: 9 });
  });

  it("an empty name is an error that blocks Save, not a change that keeps the old name", () => {
    signIn("owner");
    render(<StudioApp />);
    const name = within(setting("__label__")).getByRole("textbox");
    fireEvent.change(name, { target: { value: "  " } });
    expect(setting("__label__").textContent).toContain("Give the step a name.");
    expect(
      within(footer() as HTMLElement)
        .getByRole("button", { name: "Save" })
        .getAttribute("aria-disabled"),
    ).toBe("true");
  });

  it("a typed secret is sealed under a fresh handle of this workflow's step (never one in use) and bound in the same commit", async () => {
    const upsertSecret = vi.fn<StudioState["upsertSecret"]>(async (input) => ({
      ok: true as const,
      secret: {
        id: "s1",
        ref: input.ref,
        kind: "api_key",
        label: input.label,
        appOrBrick: input.appOrBrick,
        envScope: "all",
        keyHint: "1234",
        status: "valid",
        usedBy: [],
        updatedAt: "2026-12-08T00:00:00Z",
      },
    }));
    signIn("owner", { selection: { kind: "node", id: "n-send", workflowId: "wf-low" } });
    // Another workflow's step with the same id already sealed this handle.
    const taken = {
      id: "s0",
      ref: "sec_wf_low_n_send_key",
      kind: "api_key" as const,
      label: "x",
      appOrBrick: "x",
      envScope: "all",
      keyHint: "9999",
      status: "valid" as const,
      usedBy: [],
      updatedAt: "2026-12-08T00:00:00Z",
    };
    // The saved secrets are listed first (story 10.4 review): the taken handle comes from that list.
    const loadProjectSecrets = vi.fn<StudioState["loadProjectSecrets"]>(async () => {
      useStudioStore.setState({ secrets: [taken] });
      return [taken];
    });
    useStudioStore.setState({ commitOps, upsertSecret, loadProjectSecrets });
    render(<StudioApp />);
    const box = screen.getByTestId("inspector-node-secret-binding");
    fireEvent.click(within(box).getByRole("radio", { name: "Add new" }));
    fireEvent.change(within(box).getByLabelText("Secret value"), { target: { value: "re_test_1234" } });
    fireEvent.click(within(footer() as HTMLElement).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(commitOps).toHaveBeenCalledTimes(1));
    expect(loadProjectSecrets).toHaveBeenCalled();
    expect(upsertSecret).toHaveBeenCalledWith(expect.objectContaining({ ref: "sec_wf_low_n_send_key2", label: "Send message secret", createOnly: true }));
    const [ops] = commitOps.mock.calls[0]!;
    expect(ops.map((op) => op.type)).toEqual(["update_node", "bind_secret_ref"]);
    expect(ops[1]).toMatchObject({ targetId: "n-send", secretName: "AUTHORIZATION_BEARER", ref: "sec_wf_low_n_send_key2" });
  });

  it("Keep mine keeps the secret binding the edits carried", async () => {
    signIn("owner", { selection: { kind: "node", id: "n-send", workflowId: "wf-low" } });
    const saved = {
      id: "s0",
      ref: "sec_mail",
      kind: "api_key" as const,
      label: "Mail",
      appOrBrick: "x",
      envScope: "all",
      keyHint: "9999",
      status: "valid" as const,
      usedBy: [],
      updatedAt: "2026-12-08T00:00:00Z",
    };
    useStudioStore.setState({ commitOps, secrets: [saved] });
    render(<StudioApp />);
    // A pending secret choice (as the select would make it) and a body edit.
    typeInto(editorOf("body"), "Hi");
    act(() =>
      useStudioStore.setState({
        pendingConflict: {
          targetKind: "node",
          targetId: "n-send",
          workflowId: "wf-low",
          baseRevision: 7,
          conflictingRevision: 8,
          conflictingAuthor: { type: "human", id: "usr_2" },
          mineData: { body: "Hi" },
          aiData: { body: "Hello" },
          aiState: blueprint(),
        },
      }),
    );
    const box = screen.getByTestId("inspector-node-secret-binding");
    expect(within(box).getByRole("radio", { name: "Use a saved secret" })).toBeTruthy();
    const card = document.querySelector<HTMLElement>("[data-slot=conflict-card]")!;
    fireEvent.click(within(card).getByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(commitOps).toHaveBeenCalledTimes(1));
    expect(commitOps.mock.calls[0]![2]).toEqual({ baseRevision: 8 });
    expect(commitOps.mock.calls[0]![0][0]).toMatchObject({ type: "update_node", data: { body: "Hi" } });
  });

  it("the outputs list shows each column with its type", () => {
    signIn("owner", { selection: { kind: "node", id: "n-trigger", workflowId: "wf-low" } });
    render(<StudioApp />);
    expect(screen.getByTestId("dynamic-port-out-col-balance").textContent).toBe("balance: number");
  });

  it("selecting another step keeps focus on the canvas; Enter on a step moves focus into the inspector", async () => {
    signIn("owner");
    render(<StudioApp />);
    const card = screen.getByTestId("canvas-node-n-trigger");
    act(() => card.focus());
    act(() => useStudioStore.getState().selectItem({ kind: "node", id: "n-trigger", workflowId: "wf-low" }));
    await waitFor(() => expect(inspector().getAttribute("data-step")).toBe("n-trigger"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.activeElement).toBe(card);

    fireEvent.keyDown(card, { key: "Enter" });
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector("[data-slot=inspector]")));
  });

  it("hides the minimap on a canvas narrower than 960px, where it would cover steps", async () => {
    expect(showsMinimap(0)).toBe(true); // not measured yet
    expect(showsMinimap(MINIMAP_MIN_CANVAS_WIDTH - 1)).toBe(false);
    expect(showsMinimap(MINIMAP_MIN_CANVAS_WIDTH)).toBe(true);

    let width = 700;
    const observers: Array<() => void> = [];
    class SizedResizeObserver {
      private readonly callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
      }
      observe(target: Element) {
        // Only the canvas is sized here; other observers (React Flow, the panels) see nothing.
        if (target.getAttribute("data-testid") !== "workflow-reactflow-canvas") return;
        const fire = () => this.callback([{ target, contentRect: { width } } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver);
        observers.push(fire);
        fire();
      }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", SizedResizeObserver);
    try {
      signIn("owner");
      render(<StudioApp />);
      const canvas = screen.getByTestId("workflow-reactflow-canvas");
      await waitFor(() => expect(canvas.querySelector(".react-flow__minimap")).toBeNull());
      width = 1200;
      act(() => observers.forEach((fire) => fire()));
      await waitFor(() => expect(canvas.querySelector(".react-flow__minimap")).not.toBeNull());
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("with the workflow selected (no step), shows the workflow's details", () => {
    signIn("owner", { selection: { kind: "workflow", id: "wf-low" } });
    render(<StudioApp />);
    const details = screen.getByTestId("inspector-workflow-detail");
    expect(details.textContent).toContain("Event trigger");
    expect(details.textContent).toContain("3 steps");
    expect(details.textContent).toContain("2 connections");
    expect(details.textContent).toContain("wf-low");
  });
});
