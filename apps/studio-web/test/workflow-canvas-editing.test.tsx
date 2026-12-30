import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioApp } from "../src/App.tsx";
import { useStudioStore } from "../src/store.ts";
import { applyStudioOps, semanticHash } from "../src/types.ts";
import type { BlueprintState } from "../src/types.ts";
import { chooseMore } from "./top-bar-helpers.ts";

const emptyWorkflowBlueprint: BlueprintState = {
  schemaVersion: 2,
  project: "wf-editing-demo",
  identity: "core-auth",
  bricks: [
    { id: "core-auth", config: { sessionDuration: 7200 } },
    { id: "multi-workspace", config: {} },
    { id: "in-app-notifications", config: {} },
  ],
  entities: [],
  workflows: [],
  secretRefs: [],
};

function installBackendFetchHandler() {
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.endsWith("/ops") && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as {
        baseRevision: number;
        ops: Array<Record<string, unknown>>;
        summary?: string;
      };
      const currentState = useStudioStore.getState().projectState!;
      const nextState = applyStudioOps(currentState, body.ops);
      // As the server: a save without a base (an undo) is the next revision too.
      const nextRev = (body.baseRevision ?? useStudioStore.getState().currentRevision) + 1;
      const hash = semanticHash(nextState);
      return new Response(
        JSON.stringify({
          revision: nextRev,
          semanticHash: hash,
          state: nextState,
          author: { type: "human", id: "usr_1" },
          summary: body.summary ?? `Revision r${nextRev}`,
          createdAt: new Date().toISOString(),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ error: "unexpected request" }), { status: 404 });
  });
  return fetchSpy;
}

describe("Editable Workflow Canvas, Step Picker, and Typed Port Validation", () => {
  beforeEach(() => {
    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "alice@example.com", name: "Alice" },
      orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
      activeOrgId: "org_1",
      activeProjectId: "wf-editing-demo",
      projectState: structuredClone(emptyWorkflowBlueprint),
      activeNav: "workflows",
      currentRevision: 1,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    cleanup();
  });

  // Story 9.6: the title is the one docs/n8n-parity-scorecard.md cites (N8N-01). The palette is now the step picker at
  // the '+': its search, no trigger rows (the one trigger comes from 'Choose a trigger'), and 'Turn on first' for an
  // off brick's step, which opens the turn-on sheet (story 9.11; the legacy palette's enable-brick modal is gone).
  it("1. creates a workflow via add_workflow, searches the palette, enforces max 1 trigger per workflow, and prompts to enable disabled bricks from the palette", async () => {
    const fetchSpy = installBackendFetchHandler();
    Element.prototype.scrollIntoView = function scrollIntoView() {};
    render(<StudioApp />);

    // Create a new workflow (story 13.3: the empty page's one New workflow)
    fireEvent.click(within(screen.getByTestId("workflows-empty")).getByRole("button", { name: "New workflow" }));

    await waitFor(() => {
      expect(useStudioStore.getState().projectState?.workflows).toHaveLength(1);
    });
    expect(useStudioStore.getState().projectState?.workflows[0]?.id).toBe("wf-workflow-1");
    // Story 9.6: there is no permanent palette.
    expect(screen.queryByTestId("workflow-node-palette")).toBeNull();
    expect(screen.queryByTestId("toggle-palette-button")).toBeNull();

    // The trigger comes from 'Choose a trigger' (story 9.5).
    fireEvent.click(await screen.findByTestId("trigger-chooser-kind-webhook"));
    await waitFor(() => {
      expect(useStudioStore.getState().projectState?.workflows[0]?.nodes).toHaveLength(1);
    });

    // The '+' under the trigger opens the picker; a search and Enter add the first match, connected, in one revision.
    const commits = () => fetchSpy.mock.calls.filter(([url, init]) => String(url).endsWith("/ops") && init?.method === "POST");
    const before = commits().length;
    fireEvent.click(await screen.findByTestId("step-add-trigger-out"));
    const search = await screen.findByTestId("step-picker-search");
    expect(screen.queryByTestId("step-picker-item-core.webhook")).toBeNull();
    fireEvent.change(search, { target: { value: "if cond" } });
    expect(screen.getByTestId("step-picker-item-core.if")).toBeDefined();
    fireEvent.keyDown(search, { key: "Enter" });
    await waitFor(() => {
      const wf = useStudioStore.getState().projectState!.workflows[0]!;
      expect(wf.nodes.map((n) => n.id).sort()).toEqual(["node-if-2", "trigger"]);
      expect(wf.edges).toEqual([expect.objectContaining({ source: "trigger", sourceHandle: "out", target: "node-if-2", targetHandle: "in" })]);
    });
    expect(commits()).toHaveLength(before + 1);
    const sent = JSON.parse(String(commits().at(-1)![1]!.body)) as { ops: Array<{ type: string }> };
    expect(sent.ops.map((op) => op.type)).toEqual(["add_node", "connect_edges", "set_metadata"]);

    // On the If's 'yes' output, a click adds a step from that branch.
    fireEvent.click(await screen.findByTestId("step-add-node-if-2-true"));
    fireEvent.change(await screen.findByTestId("step-picker-search"), { target: { value: "format" } });
    fireEvent.click(screen.getByTestId("step-picker-item-core.format_template"));
    await waitFor(() => {
      const wf = useStudioStore.getState().projectState!.workflows[0]!;
      expect(wf.edges).toContainEqual(expect.objectContaining({ source: "node-if-2", sourceHandle: "true", target: "node-format-template-3" }));
    });

    // A step from an off brick says 'Turn on first' with the reason; picking it opens the turn-on sheet (story 9.11).
    fireEvent.click(await screen.findByTestId("step-add-node-format-template-3-out"));
    const offSearch = await screen.findByTestId("step-picker-search");
    fireEvent.change(offSearch, { target: { value: "credit wallet debit" } });
    const offRow = screen.getByTestId("step-picker-item-credit-wallet.debit");
    expect(offRow.textContent).toContain("Turn on first");
    expect(screen.getByTestId("step-picker-off").textContent).toContain("Ledger & Credit Wallet is off");
    expect(screen.getByTestId("step-picker-turn-on-credit-wallet").textContent).toContain("Pick it to see what turning on Ledger & Credit Wallet adds");
    const offCommits = commits().length;
    fireEvent.keyDown(offSearch, { key: "Enter" });
    await screen.findByTestId("brick-enable-sheet");
    expect(screen.queryByTestId("step-picker")).toBeNull();
    expect(screen.getByTestId("brick-enable-adds").textContent).toContain("Debit Credits");
    // The sheet says the step is added in the same change, and that the step moves money.
    expect(screen.getByTestId("brick-enable-extra-step").textContent).toBe("This also adds Debit Credits after Format Template, in the same change.");
    expect(screen.getByTestId("brick-enable-money").textContent).toContain("Ledger & Credit Wallet and Debit Credits move money.");

    // Cancel sends nothing: the brick stays off, the workflow keeps its three steps, and focus is back on the '+'.
    fireEvent.click(screen.getByTestId("brick-enable-cancel"));
    await waitFor(() => expect(screen.queryByTestId("brick-enable-sheet")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("step-add-node-format-template-3-out")));
    expect(commits()).toHaveLength(offCommits);
    expect(useStudioStore.getState().projectState!.workflows[0]!.nodes).toHaveLength(3);
    expect(useStudioStore.getState().projectState!.bricks.some((b) => b.id === "credit-wallet")).toBe(false);

    // Confirm turns the brick on and adds the step on that output in one revision: enable ops, then the step's ops.
    fireEvent.click(await screen.findByTestId("step-add-node-format-template-3-out"));
    const again = await screen.findByTestId("step-picker-search");
    fireEvent.change(again, { target: { value: "credit wallet debit" } });
    fireEvent.click(screen.getByTestId("step-picker-item-credit-wallet.debit"));
    fireEvent.click(await screen.findByTestId("brick-enable-confirm"));
    await waitFor(() => expect(screen.queryByTestId("brick-enable-sheet")).toBeNull());
    expect(commits()).toHaveLength(offCommits + 1);
    const batch = JSON.parse(String(commits().at(-1)![1]!.body)) as { ops: Array<{ type: string; brickId?: string }>; summary: string };
    expect(batch.ops.map((op) => op.type)).toEqual(["enable_brick", "add_node", "connect_edges", "set_metadata"]);
    expect(batch.ops[0]!.brickId).toBe("credit-wallet");
    expect(batch.summary).toBe("Turn on Ledger & Credit Wallet and add Debit Credits after Format Template");
    const state = useStudioStore.getState().projectState!;
    expect(state.bricks.some((b) => b.id === "credit-wallet")).toBe(true);
    expect(state.workflows[0]!.edges).toContainEqual(
      expect.objectContaining({ source: "node-format-template-3", sourceHandle: "out", target: "node-credit-wallet-debit-4" }),
    );
    expect(useStudioStore.getState().selection).toEqual({ kind: "node", id: "node-credit-wallet-debit-4", workflowId: "wf-workflow-1" });
  });

  it("2. blocks incompatible port connections with reason banner ('Cannot connect number output to array input') and connects valid ports via connect_edges", async () => {
    installBackendFetchHandler();
    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "alice@example.com", name: "Alice" },
      orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
      activeOrgId: "org_1",
      activeProjectId: "wf-editing-demo",
      projectState: {
        ...emptyWorkflowBlueprint,
        workflows: [
          {
            id: "wf-ports",
            name: "Port Validation Flow",
            trigger: { kind: "manual" },
            nodes: [
              {
                id: "node-webhook-1",
                type: "core.webhook",
                label: "Inbound Webhook",
                data: { method: "post" },
              },
              {
                id: "node-math-2",
                type: "core.math",
                label: "Math Expression",
                data: { operation: "add" },
              },
              {
                id: "node-loop-3",
                type: "core.loop",
                label: "Loop Over Items",
                data: { maxIterations: 100 },
              },
              {
                id: "node-field-map-4",
                type: "core.field_map",
                label: "Field Map",
                data: { includeUnmapped: false },
              },
            ],
            edges: [],
          },
        ],
      },
      activeNav: "workflows",
      currentRevision: 1,
    });

    render(<StudioApp />);

    // Story 13.3: wiring is 'Connect to…' (the legacy Connect Ports bar is gone). From core.math (out:number), core.loop
    // (in:array) is disabled with the reason.
    expect(screen.queryByTestId("canvas-wire-connector")).toBeNull();
    act(() => {
      window.dispatchEvent(new CustomEvent("studio:open-connect-menu", { detail: { nodeId: "node-math-2" } }));
    });
    const loop = await screen.findByTestId("connect-to-option-node-loop-3-in");
    expect((loop as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("connect-to-incompatible-reason-node-loop-3-in").textContent).toContain("takes array data, and this output gives number");
    fireEvent.click(screen.getByTestId("keyboard-connect-to-close"));
    await waitFor(() => expect(screen.queryByTestId("keyboard-connect-to-menu")).toBeNull());

    // A valid typed connection: core.webhook (out:object) -> core.field_map (in:object), as one connect_edges.
    act(() => {
      window.dispatchEvent(new CustomEvent("studio:open-connect-menu", { detail: { nodeId: "node-webhook-1" } }));
    });
    const fieldMap = await screen.findByTestId("connect-to-option-node-field-map-4-in");
    expect((fieldMap as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(fieldMap);
    await waitFor(() => {
      expect(useStudioStore.getState().projectState?.workflows[0]?.edges).toHaveLength(1);
    });
  });

  it("3. supports copy/paste with offset coordinates, delete with one-click Undo toast, and auto-layout preserving semanticHash", async () => {
    installBackendFetchHandler();
    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "alice@example.com", name: "Alice" },
      orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
      activeOrgId: "org_1",
      activeProjectId: "wf-editing-demo",
      projectState: {
        ...emptyWorkflowBlueprint,
        workflows: [
          {
            id: "wf-ops",
            name: "Canvas Ops Flow",
            trigger: { kind: "manual" },
            nodes: [
              {
                id: "node-webhook-1",
                type: "core.webhook",
                label: "Webhook Trigger",
                data: { method: "post" },
              },
              {
                id: "node-math-2",
                type: "core.math",
                label: "Calculate Total",
                data: { operation: "add" },
              },
            ],
            edges: [
              {
                id: "e-1",
                source: "node-webhook-1",
                target: "node-math-2",
                sourceHandle: "out",
                targetHandle: "in",
              },
            ],
          },
        ],
      },
      activeNav: "workflows",
      currentRevision: 1,
    });

    render(<StudioApp />);

    // Select node-math-2, Copy, and Paste
    const mathNode = await screen.findByTestId("canvas-node-node-math-2");
    fireEvent.click(mathNode);
    // Story 9.9: Copy and Paste are in the header's More.
    await chooseMore("more-copy");
    await chooseMore("more-paste");

    await waitFor(() => {
      expect(useStudioStore.getState().projectState?.workflows[0]?.nodes).toHaveLength(3);
    });
    const pastedNode = useStudioStore.getState().projectState!.workflows[0]!.nodes.find((n) => n.id.startsWith("node-math-2-copy-"));
    expect(pastedNode).toBeDefined();

    // Delete the pasted node -> Undo toast appears -> Click Undo -> Node restored
    // Story 9.9: Delete Selected is the Delete key; the toast's Undo replays the revision's stored inverse.
    fireEvent.keyDown(window, { key: "Delete" });
    await waitFor(() => {
      expect(useStudioStore.getState().projectState?.workflows[0]?.nodes).toHaveLength(2);
    });

    const undoToastButton = await screen.findByTestId("canvas-undo-toast-button");
    fireEvent.click(undoToastButton);

    await waitFor(() => {
      expect(useStudioStore.getState().projectState?.workflows[0]?.nodes).toHaveLength(3);
    });

    // Auto-Layout updates metadata.layout without changing semanticHash
    const hashBeforeAutoLayout = semanticHash(useStudioStore.getState().projectState!);
    await chooseMore("more-autolayout");
    await waitFor(() => {
      expect(useStudioStore.getState().projectState?.metadata?.layout?.["node-webhook-1"]).toBeDefined();
    });
    const hashAfterAutoLayout = semanticHash(useStudioStore.getState().projectState!);
    expect(hashAfterAutoLayout).toBe(hashBeforeAutoLayout);
  });

  const triggerOnly = (role: "owner" | "viewer") => ({
    user: { id: "usr_1", email: "alice@example.com", name: "Alice" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
    activeProjectId: "wf-editing-demo",
    activeNav: "workflows" as const,
    currentRevision: 1,
    projectState: {
      ...emptyWorkflowBlueprint,
      workflows: [
        {
          id: "wf-apps",
          name: "App Flow",
          trigger: { kind: "webhook" as const },
          nodes: [{ id: "trigger", type: "core.webhook", label: "Webhook", data: {} }],
          edges: [],
        },
      ],
    },
  });

  /** The backend's /secrets: GET lists `saved`, POST seals a key (recorded in `calls`); everything else goes to /ops. */
  const withSecrets = (fetchSpy: ReturnType<typeof installBackendFetchHandler>, saved: Array<Record<string, unknown>>) => {
    const calls: Array<Record<string, unknown>> = [];
    const opsHandler = fetchSpy.getMockImplementation()!;
    const secret = (body: Record<string, unknown>) => ({
      id: `id_${String(body.ref)}`,
      ref: body.ref,
      kind: body.kind ?? "api_key",
      label: body.label ?? "Slack",
      appOrBrick: body.appOrBrick,
      envScope: "all",
      keyHint: "…-key",
      status: "active",
      usedBy: [],
      updatedAt: new Date().toISOString(),
    });
    fetchSpy.mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      if (url.endsWith("/secrets") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        calls.push(body);
        return json({ secret: secret(body) });
      }
      if (url.endsWith("/secrets")) return json({ secrets: saved.map(secret) });
      return opsHandler(input, init);
    });
    return calls;
  };

  const pickSlack = async () => {
    fireEvent.click(await screen.findByTestId("step-add-trigger-out"));
    fireEvent.change(await screen.findByTestId("step-picker-search"), { target: { value: "slack post message" } });
    const row = screen.getAllByTestId(/^step-picker-item-int:slack\./)[0]!;
    const type = row.getAttribute("data-testid")!.replace("step-picker-item-", "");
    fireEvent.click(row);
    return type;
  };

  const opsBodies = (fetchSpy: ReturnType<typeof installBackendFetchHandler>) =>
    fetchSpy.mock.calls
      .filter(([url, init]) => String(url).endsWith("/ops") && init?.method === "POST")
      .map(([, init]) => JSON.parse(String(init!.body)) as { ops: Array<Record<string, unknown>> });

  it("4. story 9.6: an app step with no connection asks for its key in the picker, and binds it to the new step", async () => {
    const fetchSpy = installBackendFetchHandler();
    // Another app's key is saved: the list is loaded at the pick, and it is not a Slack key.
    const secretCalls = withSecrets(fetchSpy, [{ ref: "sec_wf_apps_other_key", appOrBrick: "github" }]);
    Element.prototype.scrollIntoView = function scrollIntoView() {};
    useStudioStore.getState().resetStore(triggerOnly("owner"));
    render(<StudioApp />);
    const type = await pickSlack();

    // The step is added (one change), and the picker turns into Connect Slack.
    const form = await screen.findByTestId("step-picker-connect");
    expect(form.textContent).toContain("Connect Slack");
    const step = useStudioStore.getState().projectState!.workflows[0]!.nodes.find((n) => n.type === type)!;
    expect(step).toBeDefined();

    // An empty key says what to do; a key is sealed under a handle of this step and bound to it in its own change.
    fireEvent.click(screen.getByTestId("step-picker-connect-submit"));
    expect(await screen.findByText("Paste a Slack key, or skip and connect it later from the step's settings.")).toBeDefined();
    fireEvent.change(screen.getByTestId("step-picker-connect-value"), { target: { value: "placeholder-slack-key" } });
    fireEvent.click(screen.getByTestId("step-picker-connect-submit"));
    await waitFor(() => expect(secretCalls).toHaveLength(1));
    const handle = `sec_wf_apps_${step.id.replace(/-/g, "_")}_key`;
    expect(secretCalls[0]).toMatchObject({ ref: handle, appOrBrick: "slack", value: "placeholder-slack-key", createOnly: true });
    expect(secretCalls[0]).not.toHaveProperty("bindTarget");
    await waitFor(() => expect(screen.queryByTestId("step-picker-connect")).toBeNull());
    const bodies = opsBodies(fetchSpy);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]!.ops).toEqual([
      expect.objectContaining({ type: "bind_secret_ref", targetKind: "connection", targetId: step.id, secretName: "AUTHORIZATION_BEARER", ref: handle }),
    ]);
  });

  it("4b. story 9.6: a Slack key already saved (even unbound) is used for the new step, never asked for or overwritten", async () => {
    const fetchSpy = installBackendFetchHandler();
    // Loaded from the backend at the pick: the store has no secrets until a visit to Connections.
    const secretCalls = withSecrets(fetchSpy, [{ ref: "sec_slack", appOrBrick: "slack" }]);
    Element.prototype.scrollIntoView = function scrollIntoView() {};
    useStudioStore.getState().resetStore(triggerOnly("owner"));
    expect(useStudioStore.getState().secrets).toHaveLength(0);
    render(<StudioApp />);
    const type = await pickSlack();

    await waitFor(() => expect(screen.queryByTestId("step-picker")).toBeNull());
    expect(screen.queryByTestId("step-picker-connect")).toBeNull();
    expect(secretCalls).toHaveLength(0);
    const step = useStudioStore.getState().projectState!.workflows[0]!.nodes.find((n) => n.type === type)!;
    const bodies = opsBodies(fetchSpy);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.ops.map((op) => op.type)).toEqual(["add_node", "connect_edges", "set_metadata", "bind_secret_ref"]);
    expect(bodies[0]!.ops[3]).toMatchObject({ targetId: step.id, secretName: "AUTHORIZATION_BEARER", ref: "sec_slack" });
  });

  it("4c. story 9.6: a pick on a workflow that changed meanwhile (409) adds nothing and asks to pick again", async () => {
    const fetchSpy = installBackendFetchHandler();
    const state = triggerOnly("owner");
    // The server has moved on: an agent added a step (with its place) at r2.
    const serverState = structuredClone(state.projectState);
    serverState.workflows[0]!.nodes.push({ id: "node-agent", type: "core.noop", label: "Agent step", data: {} });
    (serverState as { metadata?: Record<string, unknown> }).metadata = { layout: { "node-agent": { x: 500, y: 500 } } };
    const opsHandler = fetchSpy.getMockImplementation()!;
    fetchSpy.mockImplementation(async (input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { baseRevision?: number };
      if (String(input).endsWith("/ops") && body.baseRevision === 1) {
        return new Response(
          JSON.stringify({
            error: {
              code: "CONFLICT",
              message: "Base revision is stale",
              baseRevision: 1,
              currentRevision: 2,
              conflicts: [],
              currentState: serverState,
              interveningOps: [],
            },
          }),
          { status: 409, headers: { "content-type": "application/json" } },
        );
      }
      return opsHandler(input, init);
    });
    Element.prototype.scrollIntoView = function scrollIntoView() {};
    useStudioStore.getState().resetStore(state);
    render(<StudioApp />);

    fireEvent.click(await screen.findByTestId("step-add-trigger-out"));
    fireEvent.change(await screen.findByTestId("step-picker-search"), { target: { value: "no-op" } });
    fireEvent.click(screen.getByTestId("step-picker-item-core.noop"));
    expect((await screen.findByTestId("step-picker-error")).textContent).toBe("This workflow changed. Pick the step again.");
    // Nothing added; the canvas shows the server's workflow (the agent's step), and the picker stays open.
    expect(useStudioStore.getState().currentRevision).toBe(2);
    expect(useStudioStore.getState().projectState!.workflows[0]!.nodes.map((n) => n.id)).toEqual(["trigger", "node-agent"]);
    expect(screen.getByTestId("step-picker")).toBeDefined();

    // Picking again sends only the new step's place, on r2: the agent's place stays.
    fireEvent.click(screen.getByTestId("step-picker-item-core.noop"));
    await waitFor(() => expect(useStudioStore.getState().projectState!.workflows[0]!.nodes).toHaveLength(3));
    const second = opsBodies(fetchSpy).at(-1)!;
    expect(second).toMatchObject({ baseRevision: 2 });
    const layoutOp = second.ops.find((op) => op.type === "set_metadata") as { metadata: { layout: Record<string, unknown> } };
    expect(Object.keys(layoutOp.metadata.layout)).toEqual(["node-noop-3"]);
    expect(useStudioStore.getState().projectState!.metadata?.layout?.["node-agent"]).toEqual({ x: 500, y: 500 });
  });

  it("5. story 9.6: a viewer has no '+' (the canvas is read-only), and a builder has one under each output", async () => {
    installBackendFetchHandler();
    useStudioStore.getState().resetStore(triggerOnly("viewer"));
    const { unmount } = render(<StudioApp />);
    expect(await screen.findByTestId("canvas-node-trigger")).toBeDefined();
    expect(screen.queryByTestId("step-add-trigger-out")).toBeNull();
    unmount();

    useStudioStore.getState().resetStore(triggerOnly("owner"));
    render(<StudioApp />);
    const plus = await screen.findByTestId("step-add-trigger-out");
    // The last step's '+' shows without hover.
    expect(plus.getAttribute("data-always")).toBe("true");
    expect(plus.getAttribute("aria-label")).toBe("Add a step after Webhook");
  });

  it("6. story 9.6: a step whose input can't take the output's data is not added, and the picker says why", async () => {
    const fetchSpy = installBackendFetchHandler();
    Element.prototype.scrollIntoView = function scrollIntoView() {};
    const state = triggerOnly("owner");
    state.projectState.workflows[0]!.nodes.push({ id: "node-math-2", type: "core.math", label: "Total", data: {} });
    state.projectState.workflows[0]!.edges.push({ id: "e1", source: "trigger", target: "node-math-2", sourceHandle: "out", targetHandle: "in" } as never);
    useStudioStore.getState().resetStore(state);
    render(<StudioApp />);

    fireEvent.click(await screen.findByTestId("step-add-node-math-2-out"));
    fireEvent.change(await screen.findByTestId("step-picker-search"), { target: { value: "bounded loop" } });
    fireEvent.click(screen.getByTestId("step-picker-item-core.loop"));
    expect((await screen.findByTestId("step-picker-error")).textContent).toBe(
      "Bounded Loop can't follow this output. Cannot connect number output to array input",
    );
    expect(fetchSpy.mock.calls.filter(([url]) => String(url).endsWith("/ops"))).toHaveLength(0);
    expect(useStudioStore.getState().projectState!.workflows[0]!.nodes).toHaveLength(2);
  });
  /** Story 9.11: a workflow of a webhook and a Total step, with Ledger & Credit Wallet off. */
  const withTotal = () => {
    const state = triggerOnly("owner");
    state.projectState.workflows[0]!.nodes.push({ id: "node-math-2", type: "core.math", label: "Total", data: {} });
    state.projectState.workflows[0]!.edges.push({ id: "e1", source: "trigger", target: "node-math-2", sourceHandle: "out", targetHandle: "in" } as never);
    return state;
  };
  const pickDebit = async () => {
    fireEvent.click(await screen.findByTestId("step-add-node-math-2-out"));
    fireEvent.change(await screen.findByTestId("step-picker-search"), { target: { value: "credit wallet debit" } });
    fireEvent.click(screen.getByTestId("step-picker-item-credit-wallet.debit"));
  };

  it("7. story 9.11: picking an off brick's step while another change saves shows one alert, opens no sheet and sends nothing", async () => {
    const fetchSpy = installBackendFetchHandler();
    Element.prototype.scrollIntoView = function scrollIntoView() {};
    useStudioStore.getState().resetStore(withTotal());
    render(<StudioApp />);
    fireEvent.click(await screen.findByTestId("step-add-node-math-2-out"));
    fireEvent.change(await screen.findByTestId("step-picker-search"), { target: { value: "credit wallet debit" } });
    useStudioStore.setState({ isMutating: true });
    fireEvent.click(screen.getByTestId("step-picker-item-credit-wallet.debit"));

    const alert = await screen.findByTestId("step-picker-error");
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toBe("Another change is still saving.");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.queryByTestId("brick-enable-sheet")).toBeNull();
    expect(fetchSpy.mock.calls.filter(([url]) => String(url).endsWith("/ops"))).toHaveLength(0);
  });

  it("8. story 9.11: a turn-on sheet whose step was removed meanwhile closes, says why in the page alert, and gives focus back to the canvas", async () => {
    const fetchSpy = installBackendFetchHandler();
    Element.prototype.scrollIntoView = function scrollIntoView() {};
    useStudioStore.getState().resetStore(withTotal());
    render(<StudioApp />);
    await pickDebit();
    await screen.findByTestId("brick-enable-sheet");
    expect(useStudioStore.getState().canvasAlert).toBeNull();

    // An agent removes Total (the step the new one would follow): its '+' is gone with it.
    const state = structuredClone(useStudioStore.getState().projectState!);
    state.workflows[0]!.nodes = state.workflows[0]!.nodes.filter((n) => n.id !== "node-math-2");
    state.workflows[0]!.edges = [];
    useStudioStore.setState({ projectState: state, currentRevision: 2 });

    await waitFor(() => expect(screen.queryByTestId("brick-enable-sheet")).toBeNull());
    expect(useStudioStore.getState().canvasAlert).toEqual({ text: "This workflow changed. Pick the step again." });
    await waitFor(() => expect(document.activeElement?.getAttribute("data-testid")).toBe("canvas-node-trigger"));
    expect(fetchSpy.mock.calls.filter(([url]) => String(url).endsWith("/ops"))).toHaveLength(0);
    expect(useStudioStore.getState().projectState!.bricks.some((b) => b.id === "credit-wallet")).toBe(false);
  });
});
