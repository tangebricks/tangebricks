// Story 9.1: the Workflows page on the new shell. The floating header (switcher, trigger tag, save state, a viewer's
// lock and reason), the redesigned step cards with the selected step lit, renaming a step on its card as one revision
// (double-click or F2; Esc cancels; nothing is sent for an empty or unchanged name; a viewer cannot), and the page's
// loading, empty and missing-workflow states.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioApp } from "../src/App.tsx";
import { WorkflowsPage, workflowsPageState } from "../src/pages/workflows/index.tsx";
import { useStudioStore } from "../src/store.ts";
import { STEP_CARD_COPY } from "../src/copy/canvas.ts";
import { TRIGGER_CHOOSER_COPY, TRIGGER_KINDS, WORKFLOWS_COPY } from "../src/copy/workflows.ts";
import { connection } from "../src/sync-status.ts";
import type { BlueprintState, WorkflowDefinition } from "../src/types.ts";
import { openMenu } from "./top-bar-helpers.ts";

const billing: WorkflowDefinition = {
  id: "wf-billing",
  name: "Billing credit top-up",
  trigger: { kind: "webhook", path: "/webhooks/stripe" },
  nodes: [
    { id: "n-start", type: "core.webhook", label: "Payment received", data: {} },
    { id: "n-pick", type: "transform.pick", label: "Pick the amount", data: { path: "amount" } },
  ],
  edges: [{ id: "e1", source: "n-start", target: "n-pick", sourceHandle: "out", targetHandle: "in" }],
};

const digest: WorkflowDefinition = {
  id: "wf-digest",
  name: "Nightly digest",
  trigger: { kind: "schedule", cron: "0 2 * * *" },
  nodes: [{ id: "n-cron", type: "core.schedule", label: "At 2am", data: {} }],
  edges: [],
};

const blueprint = (workflows: WorkflowDefinition[]): BlueprintState => ({
  schemaVersion: 2,
  project: "acme-saas",
  identity: "core-auth",
  bricks: [{ id: "core-auth", config: {} }],
  entities: [],
  workflows,
  secretRefs: [],
});

// React Flow keeps a step it has not measured (jsdom measures nothing) hidden, so the field is found by its label.
const nameField = () => document.querySelector<HTMLInputElement>('input[aria-label="Step name"]');

function signIn(role: "owner" | "viewer", workflows: WorkflowDefinition[] | null, extra: Record<string, unknown> = {}) {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
    projectState: workflows ? blueprint(workflows) : null,
    activeNav: "workflows",
    ...extra,
  });
}

describe("Workflows page (story 9.1)", () => {
  let commitOps: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    useStudioStore.getState().resetStore();
    commitOps = vi.fn(async () => ({ ok: true as const }));
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("works out its state from the URL's workflow, the store's and a replayed run's", () => {
    const base = { loaded: true, workflows: [billing, digest], workflowId: null, activeWorkflowId: null, replayed: null };
    expect(workflowsPageState({ ...base, loaded: false })).toEqual({ kind: "loading" });
    expect(workflowsPageState(base)).toMatchObject({ kind: "canvas", current: billing });
    expect(workflowsPageState({ ...base, activeWorkflowId: "wf-digest" })).toMatchObject({ kind: "canvas", current: digest });
    expect(workflowsPageState({ ...base, workflowId: "wf-digest" })).toMatchObject({ kind: "canvas", current: digest });
    expect(workflowsPageState({ ...base, workflowId: "nope" })).toEqual({ kind: "missing", first: billing });
    // No workflows at all: the empty state, whatever the URL names.
    expect(workflowsPageState({ ...base, workflows: [], workflowId: "nope" })).toMatchObject({ kind: "canvas", current: null });
    // A replayed run shows the workflow as it was.
    expect(workflowsPageState({ ...base, workflowId: "nope", replayed: digest })).toMatchObject({ kind: "canvas", current: digest });
  });

  it("shows the header and the steps as cards; the selected step is lit; the switcher and trigger tag name the workflow", () => {
    signIn("owner", [billing, digest], { selection: { kind: "node", id: "n-pick", workflowId: "wf-billing" }, activeWorkflowId: "wf-billing" });
    render(<StudioApp />);

    expect(screen.getByTestId("workflows-page").getAttribute("data-workflow")).toBe("wf-billing");
    const bar = screen.getByRole("group", { name: "Workflow" });
    expect(bar.textContent).toContain("Billing credit top-up");
    expect(screen.getByTestId("workflow-trigger-tag").textContent).toBe("Webhook trigger");
    expect(screen.getByTestId("workflow-save-state").textContent).toBe("Saved");
    expect(screen.queryByTestId("workflow-read-only")).toBeNull();

    const pick = screen.getByTestId("canvas-node-n-pick");
    expect(pick.getAttribute("data-selected")).toBe("true");
    expect(pick.className).toContain("elev-lit");
    expect(pick.querySelector("[data-slot=light-pool]")).not.toBeNull();
    expect(pick.getAttribute("aria-label")).toBe("Pick the amount, Logic step, selected");
    const start = screen.getByTestId("canvas-node-n-start");
    expect(start.getAttribute("data-selected")).toBe("false");
    expect(start.className).toContain("elev-2");
    expect(start.querySelector("[data-slot=light-pool]")).toBeNull();

    // Clicking another step selects it (the store's selection is the URL's ?step=).
    fireEvent.click(start);
    expect(useStudioStore.getState().selection).toEqual({ kind: "node", id: "n-start", workflowId: "wf-billing" });
    expect(screen.getByTestId("canvas-node-n-start").getAttribute("data-selected")).toBe("true");
  });

  it("shows Saving and Offline from the store's sync status", () => {
    signIn("owner", [billing]);
    render(<StudioApp />);
    act(() => useStudioStore.setState({ isMutating: true }));
    expect(screen.getByTestId("workflow-save-state").textContent).toBe("Saving");
    act(() => connection.setBrowserOffline(true));
    expect(screen.getByTestId("workflow-save-state").textContent).toBe("Offline");
    act(() => {
      connection.setBrowserOffline(false);
      useStudioStore.setState({ isMutating: false });
    });
    expect(screen.getByTestId("workflow-save-state").textContent).toBe("Saved");
  });

  it("renames a step on its card as one revision: double-click or F2, Enter saves, Esc cancels, an unchanged name sends nothing", () => {
    signIn("owner", [billing], { activeWorkflowId: "wf-billing" });
    useStudioStore.setState({ commitOps: commitOps as never });
    render(<StudioApp />);

    const card = () => screen.getByTestId("canvas-node-n-pick");
    const name = () => card().querySelector<HTMLElement>("[data-slot=step-name]")!;

    fireEvent.doubleClick(name());
    let field = nameField()!;
    fireEvent.change(field, { target: { value: "  Pick the invoice amount  " } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(commitOps).toHaveBeenCalledTimes(1);
    const [ops, summary] = commitOps.mock.calls[0]!;
    expect(ops).toEqual([expect.objectContaining({ type: "update_node", workflowId: "wf-billing", nodeId: "n-pick", label: "Pick the invoice amount" })]);
    expect(ops).toHaveLength(1);
    expect(summary).toBe("Rename step to Pick the invoice amount");

    // F2 opens the field; Esc leaves the name as it was and sends nothing.
    fireEvent.keyDown(card(), { key: "F2" });
    field = nameField()!;
    fireEvent.change(field, { target: { value: "Something else" } });
    fireEvent.keyDown(field, { key: "Escape" });
    expect(nameField()).toBeNull();
    expect(commitOps).toHaveBeenCalledTimes(1);

    // An unchanged or empty name sends nothing.
    fireEvent.keyDown(card(), { key: "F2" });
    fireEvent.keyDown(nameField()!, { key: "Enter" });
    fireEvent.keyDown(card(), { key: "F2" });
    field = nameField()!;
    fireEvent.change(field, { target: { value: "   " } });
    fireEvent.blur(field);
    expect(commitOps).toHaveBeenCalledTimes(1);
  });

  it("a viewer sees the lock and the reason, and cannot rename a step", () => {
    signIn("viewer", [billing], { activeWorkflowId: "wf-billing" });
    useStudioStore.setState({ commitOps: commitOps as never });
    render(<StudioApp />);

    expect(screen.getByTestId("workflow-read-only").textContent).toBe("Viewers can't change this project. Ask an owner, admin or builder.");
    const card = screen.getByTestId("canvas-node-n-pick");
    fireEvent.doubleClick(card.querySelector("[data-slot=step-name]")!);
    fireEvent.keyDown(card, { key: "F2" });
    expect(nameField()).toBeNull();
    expect(commitOps).not.toHaveBeenCalled();
  });

  it("the trigger tag follows the workflow's trigger step, not a record that still says manual", () => {
    // A new workflow is created with trigger: manual; adding a webhook step doesn't change that record.
    const intake: WorkflowDefinition = {
      id: "wf-intake",
      name: "Order intake",
      trigger: { kind: "manual" },
      nodes: [
        { id: "node-webhook-1", type: "core.webhook", label: "Webhook", data: {} },
        { id: "node-math-2", type: "core.math", label: "Math", data: {} },
      ],
      edges: [],
    };
    signIn("owner", [intake], { activeWorkflowId: "wf-intake" });
    render(<StudioApp />);
    expect(screen.getByTestId("workflow-trigger-tag").textContent).toBe("Webhook trigger");
  });

  it("does not rename while a change is still saving", () => {
    signIn("owner", [billing], { activeWorkflowId: "wf-billing", isMutating: true });
    useStudioStore.setState({ commitOps: commitOps as never, isMutating: true });
    render(<StudioApp />);
    const card = screen.getByTestId("canvas-node-n-pick");
    fireEvent.doubleClick(card.querySelector("[data-slot=step-name]")!);
    fireEvent.keyDown(card, { key: "F2" });
    expect(nameField()).toBeNull();
    expect(commitOps).not.toHaveBeenCalled();
  });

  it("while comparing or reviewing a proposal, a card neither renames nor deletes (compare never writes the live blueprint)", () => {
    const before = blueprint([billing]);
    const after = blueprint([{ ...billing, nodes: [...billing.nodes, { id: "n-new", type: "transform.pick", label: "New", data: {} }] }]);
    signIn("owner", [billing], {
      activeWorkflowId: "wf-billing",
      canvasVisualDiff: {
        fromRev: 3,
        toRev: 4,
        fromState: before,
        toState: after,
        diff: {
          workflows: {
            added: [],
            removed: [],
            updated: [
              {
                id: "wf-billing",
                nodesAdded: [after.workflows[0]!.nodes[2]],
                nodesRemoved: [],
                nodesUpdated: [],
                edgesAdded: [],
                edgesRemoved: [],
              },
            ],
          },
        } as never,
      },
    });
    useStudioStore.setState({ commitOps: commitOps as never });
    render(<StudioApp />);
    const card = screen.getByTestId("canvas-node-n-pick");
    fireEvent.doubleClick(card.querySelector("[data-slot=step-name]")!);
    fireEvent.keyDown(card, { key: "F2" });
    expect(nameField()).toBeNull();
    fireEvent.keyDown(card, { key: "Delete" });
    expect(commitOps).not.toHaveBeenCalled();
  });

  it("during a run replay, Delete on a card sends no remove_node and the card can't rename", () => {
    signIn("owner", [billing], {
      activeWorkflowId: "wf-billing",
      activeReplayRun: {
        run: { runId: "run_1", workflowId: "wf-billing", status: "succeeded", startedAt: "2026-12-07T10:00:00.000Z" },
        stepEvents: [],
        nodeMap: {},
        currentRevision: 3,
        historicalRevision: 3,
        isHistoricalRevision: false,
        historicalState: blueprint([billing]),
        historicalWorkflow: billing,
      } as never,
    });
    useStudioStore.setState({ commitOps: commitOps as never });
    render(<StudioApp />);
    const card = screen.getByTestId("canvas-node-n-pick");
    fireEvent.keyDown(card, { key: "Delete" });
    fireEvent.keyDown(card, { key: "Backspace" });
    fireEvent.keyDown(card, { key: "F2" });
    expect(nameField()).toBeNull();
    expect(commitOps.mock.calls.flatMap(([ops]) => ops as Array<{ type: string }>).filter((op) => op.type === "remove_node")).toEqual([]);
  });

  it("the card's words come from src/copy", () => {
    signIn("owner", [billing], { activeWorkflowId: "wf-billing" });
    render(<StudioApp />);
    const name = screen.getByTestId("canvas-node-n-pick").querySelector<HTMLElement>("[data-slot=step-name]")!;
    expect(name.title).toBe(STEP_CARD_COPY.renameHint("Pick the amount"));
    fireEvent.doubleClick(name);
    expect(nameField()?.getAttribute("aria-label")).toBe(STEP_CARD_COPY.nameField);
  });

  it("shows a skeleton while the project loads, and a teaching empty state with New workflow when it has none", () => {
    signIn("owner", null);
    const { unmount } = render(<StudioApp />);
    expect(screen.getByTestId("workflows-page").getAttribute("data-state")).toBe("loading");
    expect(screen.getByRole("status", { name: "Loading the workflows" })).toBeTruthy();
    unmount();

    signIn("owner", []);
    useStudioStore.setState({ commitOps: commitOps as never });
    render(<StudioApp />);
    expect(screen.getByTestId("workflows-page").getAttribute("data-state")).toBe("empty");
    expect(screen.getByTestId("workflows-empty").textContent).toContain("Workflows run your app's steps when something happens.");
    fireEvent.click(screen.getByRole("button", { name: "New workflow" }));
    // Story 9.5: New workflow is one add_workflow op (it then opens on 'Choose a trigger').
    expect(commitOps).toHaveBeenCalledTimes(1);
    expect(commitOps.mock.calls[0]![0]).toEqual([
      expect.objectContaining({
        type: "add_workflow",
        workflow: { id: "wf-workflow-1", name: "Workflow 1", trigger: { kind: "manual" }, nodes: [], edges: [] },
      }),
    ]);
  });

  it("a viewer's New workflow is disabled with the reason", () => {
    signIn("viewer", []);
    render(<StudioApp />);
    const button = screen.getByRole("button", { name: "New workflow" });
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByTestId("workflows-empty").textContent).toContain("Viewers can't change this project.");
  });

  it("a workflow the URL names that does not exist says so and opens the first one", () => {
    signIn("owner", [billing, digest]);
    render(<WorkflowsPage workflowId="wf-gone" />);
    expect(screen.getByTestId("workflows-page").getAttribute("data-state")).toBe("missing");
    expect(screen.getByText("This workflow doesn't exist.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open Billing credit top-up" }));
    expect(useStudioStore.getState().selection).toEqual({ kind: "workflow", id: "wf-billing" });
    expect(useStudioStore.getState().activeWorkflowId).toBe("wf-billing");
  });
  describe("renaming the workflow from the switcher (story 9.4)", () => {
    const workflowField = () => screen.queryByRole("textbox", { name: WORKFLOWS_COPY.renameField }) as HTMLInputElement | null;
    const startRename = async () => {
      const menu = await openMenu("workflow-switcher");
      await userEvent.setup().click(within(menu).getByTestId("workflow-rename"));
      return workflowField()!;
    };

    it("sends one rename_workflow op (one revision) on Enter; the id stays, the name is trimmed", async () => {
      signIn("owner", [billing, digest], { activeWorkflowId: "wf-billing" });
      useStudioStore.setState({ commitOps: commitOps as never });
      render(<StudioApp />);

      const field = await startRename();
      expect(field.value).toBe("Billing credit top-up");
      fireEvent.change(field, { target: { value: "  Billing top-up  " } });
      fireEvent.keyDown(field, { key: "Enter" });
      expect(commitOps).toHaveBeenCalledTimes(1);
      const [ops, summary] = commitOps.mock.calls[0]!;
      expect(ops).toEqual([expect.objectContaining({ type: "rename_workflow", workflowId: "wf-billing", name: "Billing top-up" })]);
      expect(ops).toHaveLength(1);
      expect(summary).toBe(WORKFLOWS_COPY.renameSummary("Billing top-up"));
      expect(workflowField()).toBeNull();
      expect(screen.getByTestId("workflow-switcher")).toBeTruthy();
    });

    it("Esc cancels; an unchanged or empty name sends nothing", async () => {
      signIn("owner", [billing], { activeWorkflowId: "wf-billing" });
      useStudioStore.setState({ commitOps: commitOps as never });
      render(<StudioApp />);

      let field = await startRename();
      fireEvent.change(field, { target: { value: "Something else" } });
      fireEvent.keyDown(field, { key: "Escape" });
      expect(workflowField()).toBeNull();

      field = await startRename();
      fireEvent.keyDown(field, { key: "Enter" });
      field = await startRename();
      fireEvent.change(field, { target: { value: "   " } });
      fireEvent.blur(field);
      expect(commitOps).not.toHaveBeenCalled();
    });

    it("a viewer sees Rename workflow disabled with the reason", async () => {
      signIn("viewer", [billing], { activeWorkflowId: "wf-billing" });
      useStudioStore.setState({ commitOps: commitOps as never });
      render(<StudioApp />);
      const menu = await openMenu("workflow-switcher");
      const item = within(menu).getByTestId("workflow-rename");
      expect(item.getAttribute("aria-disabled")).toBe("true");
      expect(item.textContent).toContain("Viewers can't change this project.");
      await userEvent.setup().click(item);
      expect(workflowField()).toBeNull();
      expect(commitOps).not.toHaveBeenCalled();
    });

    it("a name typed while another change saves stays open with the reason, and Enter sends it once saved", async () => {
      signIn("owner", [billing], { activeWorkflowId: "wf-billing" });
      useStudioStore.setState({ commitOps: commitOps as never });
      render(<StudioApp />);
      const field = await startRename();
      act(() => useStudioStore.setState({ isMutating: true }));
      fireEvent.change(field, { target: { value: "Billing top-up" } });
      fireEvent.keyDown(field, { key: "Enter" });
      expect(commitOps).not.toHaveBeenCalled();
      expect(workflowField()).not.toBeNull();
      expect(screen.getByTestId("workflow-name-field-message").textContent).toBe(WORKFLOWS_COPY.renameBusy);
      fireEvent.blur(workflowField()!);
      expect(workflowField()).not.toBeNull();

      act(() => useStudioStore.setState({ isMutating: false }));
      fireEvent.keyDown(workflowField()!, { key: "Enter" });
      expect(commitOps).toHaveBeenCalledTimes(1);
      expect(commitOps.mock.calls[0]![0]).toEqual([expect.objectContaining({ type: "rename_workflow", name: "Billing top-up" })]);
      expect(workflowField()).toBeNull();
    });

    it("focus returns to the switcher after Enter or Esc, not after saving by leaving the field", async () => {
      signIn("owner", [billing], { activeWorkflowId: "wf-billing" });
      useStudioStore.setState({ commitOps: commitOps as never });
      // The header's focus move waits a frame; here frames run when the test says, after React has drawn the switcher
      // again (as a browser's next frame would). Only around the finish, so the menu's own frames run as usual.
      const finishWithFrames = (finish: () => void) => {
        const queued: FrameRequestCallback[] = [];
        const frames = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
          queued.push(cb);
          return queued.length;
        });
        finish();
        frames.mockRestore();
        act(() => queued.forEach((cb) => cb(0)));
      };
      render(<StudioApp />);

      let field = await startRename();
      finishWithFrames(() => fireEvent.keyDown(field, { key: "Escape" }));
      expect(document.activeElement).toBe(screen.getByTestId("workflow-switcher"));

      field = await startRename();
      fireEvent.change(field, { target: { value: "Billing by blur" } });
      const elsewhere = screen.getByTestId("workflow-trigger-tag");
      elsewhere.setAttribute("tabindex", "-1");
      finishWithFrames(() => elsewhere.focus());
      expect(commitOps).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(elsewhere);
    });

    it("the legacy strip no longer renames by remove + add", () => {
      signIn("owner", [billing], { activeWorkflowId: "wf-billing" });
      render(<StudioApp />);
      expect(screen.queryByTestId("rename-workflow-button")).toBeNull();
      expect(screen.queryByTestId("rename-workflow-form")).toBeNull();
    });
  });
  describe("choosing a trigger (story 9.5)", () => {
    const fresh: WorkflowDefinition = { id: "wf-fresh", name: "Fresh", trigger: { kind: "manual" }, nodes: [], edges: [] };
    const withEntities = (workflows: WorkflowDefinition[]) => ({
      ...blueprint(workflows),
      bricks: [
        { id: "core-auth", config: {} },
        { id: "dynamic-entities", config: {} },
      ],
    });

    it("an empty workflow shows 'Choose a trigger' with the five kinds, one line each", () => {
      signIn("owner", [fresh], { activeWorkflowId: "wf-fresh" });
      render(<StudioApp />);
      const card = screen.getByTestId("choose-a-trigger");
      expect(within(card).getByRole("heading", { name: TRIGGER_CHOOSER_COPY.title })).toBeTruthy();
      const kinds = within(card).getAllByRole("button");
      expect(kinds.map((b) => b.getAttribute("data-testid"))).toEqual(TRIGGER_KINDS.map((k) => `trigger-chooser-kind-${k}`));
      for (const kind of TRIGGER_KINDS) {
        expect(within(card).getByTestId(`trigger-chooser-kind-${kind}`).textContent).toContain(TRIGGER_CHOOSER_COPY.kinds[kind].line);
      }
      expect(screen.getByTestId("workflow-trigger-tag").textContent).toBe("Manual trigger");
    });

    it("picking a kind is one set_workflow_trigger op: the record and a new trigger step", () => {
      signIn("owner", [fresh], { activeWorkflowId: "wf-fresh" });
      useStudioStore.setState({ commitOps: commitOps as never });
      render(<StudioApp />);
      fireEvent.click(screen.getByTestId("trigger-chooser-kind-webhook"));
      expect(commitOps).toHaveBeenCalledTimes(1);
      const [ops, summary] = commitOps.mock.calls[0]!;
      expect(ops).toEqual([
        expect.objectContaining({
          type: "set_workflow_trigger",
          workflowId: "wf-fresh",
          trigger: { kind: "webhook" },
          step: expect.objectContaining({ id: "trigger", type: "core.webhook", position: { x: 48, y: 48 } }),
        }),
      ]);
      expect(summary).toBe("Start with a webhook trigger");
    });

    it("an event lists only the events turned-on bricks declare; picking one sets an event trigger", () => {
      signIn("owner", [fresh], { activeWorkflowId: "wf-fresh", projectState: withEntities([fresh]) });
      useStudioStore.setState({ commitOps: commitOps as never });
      render(<StudioApp />);
      fireEvent.click(screen.getByTestId("trigger-chooser-kind-event"));
      expect(commitOps).not.toHaveBeenCalled();
      const list = screen.getByRole("list", { name: TRIGGER_CHOOSER_COPY.eventsLabel });
      const choices = within(list)
        .getAllByRole("button")
        .map((b) => b.getAttribute("data-testid"));
      expect(choices).toEqual(["trigger-chooser-choice-dynamic-entities.record_created"]);
      fireEvent.click(screen.getByTestId("trigger-chooser-choice-dynamic-entities.record_created"));
      expect(commitOps.mock.calls[0]![0]).toEqual([
        expect.objectContaining({
          type: "set_workflow_trigger",
          trigger: { kind: "event", event: "dynamic-entities.record_created" },
          step: expect.objectContaining({ type: "dynamic-entities.record_created" }),
        }),
      ]);
      expect(commitOps.mock.calls[0]![1]).toBe("Start with an event trigger");
    });

    it("with no turned-on brick that declares an event, Event says so", () => {
      signIn("owner", [fresh], { activeWorkflowId: "wf-fresh" });
      render(<StudioApp />);
      fireEvent.click(screen.getByTestId("trigger-chooser-kind-event"));
      expect(screen.getByTestId("trigger-chooser-empty").textContent).toBe(TRIGGER_CHOOSER_COPY.eventsEmpty);
      fireEvent.click(screen.getByTestId("trigger-chooser-back"));
      expect(screen.getByTestId("trigger-chooser-kind-manual")).toBeTruthy();
    });

    it("the trigger tag opens 'Change the trigger'; a change keeps the trigger step's id", async () => {
      signIn("owner", [billing], { activeWorkflowId: "wf-billing" });
      useStudioStore.setState({ commitOps: commitOps as never });
      render(<StudioApp />);
      expect(screen.queryByTestId("choose-a-trigger")).toBeNull();
      await userEvent.setup().click(screen.getByTestId("workflow-trigger-tag"));
      const current = await screen.findByTestId("trigger-change-kind-webhook");
      expect(current.getAttribute("aria-current")).toBe("true");
      fireEvent.click(screen.getByTestId("trigger-change-kind-schedule"));
      expect(commitOps.mock.calls[0]![0]).toEqual([
        expect.objectContaining({
          type: "set_workflow_trigger",
          trigger: { kind: "schedule" },
          step: expect.objectContaining({ id: "n-start", type: "core.schedule" }),
        }),
      ]);
      expect(commitOps.mock.calls[0]![0][0].step.position).toBeUndefined();

      // Picking the trigger it already has sends nothing (its settings stay).
      await userEvent.setup().click(screen.getByTestId("workflow-trigger-tag"));
      fireEvent.click(await screen.findByTestId("trigger-change-kind-webhook"));
      expect(commitOps).toHaveBeenCalledTimes(1);
    });

    it("a viewer sees the kinds disabled with the reason, and the tag is not a button", () => {
      signIn("viewer", [fresh], { activeWorkflowId: "wf-fresh" });
      useStudioStore.setState({ commitOps: commitOps as never });
      render(<StudioApp />);
      const card = screen.getByTestId("choose-a-trigger");
      expect(card.textContent).toContain("Viewers can't change this project.");
      const manual = screen.getByTestId("trigger-chooser-kind-manual") as HTMLButtonElement;
      expect(manual.disabled).toBe(true);
      fireEvent.click(manual);
      expect(commitOps).not.toHaveBeenCalled();
      expect(screen.getByTestId("workflow-trigger-tag").tagName).toBe("SPAN");
    });

    it("New workflow in the switcher creates one and opens it", async () => {
      signIn("owner", [billing], { activeWorkflowId: "wf-billing" });
      useStudioStore.setState({ commitOps: commitOps as never });
      render(<StudioApp />);
      const menu = await openMenu("workflow-switcher");
      await userEvent.setup().click(within(menu).getByTestId("workflow-new"));
      expect(commitOps).toHaveBeenCalledTimes(1);
      expect(commitOps.mock.calls[0]![0]).toEqual([
        expect.objectContaining({ type: "add_workflow", workflow: expect.objectContaining({ id: "wf-workflow-2", name: "Workflow 2", nodes: [] }) }),
      ]);
      expect(commitOps.mock.calls[0]![1]).toBe(WORKFLOWS_COPY.newWorkflowSummary("Workflow 2"));
      await act(async () => {});
      expect(useStudioStore.getState().activeWorkflowId).toBe("wf-workflow-2");
    });
  });
});
