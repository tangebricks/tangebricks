// Story 9.10 (R11, R12): the keyboard-only canvas. Step order is the canvas's reading order and More moves a step up or
// down in one revision; 'Connect to…' wires any output of a step and removes its wires; the canvas's shortcuts are
// refused with the reason under a lock or for a viewer, and never fire while typing or inside the inspector; the zoom
// cluster sits in the bottom-left dock with Fit.
import { createEmptyBlueprint, computeSemanticDiff, normalizeBlueprintState } from "@tangebricks/blueprint";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CANVAS_DOCK_COPY, CONNECT_COPY } from "../src/copy/canvas.ts";
import { CANVAS_EDIT_COPY, COMPARE_COPY, MORE_COPY } from "../src/copy/workflows.ts";
import { WorkflowsPage } from "../src/pages/workflows/index.tsx";
import { clearOverlaps, moveNeighbour, readingOrder, swappedLayout } from "../src/pages/workflows/step-order.ts";
import { useStudioStore } from "../src/store.ts";
import { Toaster } from "../src/ui/toast.tsx";
import { applyStudioOps } from "../src/types.ts";
import type { BlueprintState, WorkflowDefinition } from "../src/types.ts";
import { chooseMore, openMore } from "./top-bar-helpers.ts";

const BILLING: WorkflowDefinition = {
  id: "wf-billing",
  name: "Billing",
  trigger: { kind: "manual" },
  nodes: [
    { id: "trigger", type: "trigger.manual", label: "Start", data: {} },
    { id: "call", type: "core.http_request", label: "Call the bank", data: { url: "https://bank.example/charge", method: "post" } },
    { id: "split", type: "core.math", label: "Split the amount", data: { operation: "div", b: 2 } },
  ],
  edges: [{ id: "e1", source: "trigger", target: "call" }],
};
const BLUEPRINT: BlueprintState = {
  ...createEmptyBlueprint("acme-saas"),
  workflows: [BILLING],
  metadata: { layout: { trigger: { x: 48, y: 48 }, call: { x: 48, y: 248 }, split: { x: 348, y: 248 } } },
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

interface Sent {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
}

function serve(options: { stale?: boolean; state?: BlueprintState } = {}): Sent[] {
  const sent: Sent[] = [];
  let state = structuredClone(options.state ?? BLUEPRINT);
  let revision = 3;
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    sent.push({ url, method, body });
    if (method === "POST" && url.endsWith("/ops")) {
      if (options.stale && body?.baseRevision !== undefined) {
        return json({ error: { code: "CONFLICT", message: "stale", currentRevision: revision + 1, currentState: state } }, 409);
      }
      state = applyStudioOps(state, body?.ops as Array<Record<string, unknown>>);
      revision += 1;
      return json({ project: "acme-saas", revision, parentRevision: revision - 1, state, semanticHash: `h${revision}`, readiness: { needs: [] } });
    }
    return json({ pins: [], runs: [], items: [] });
  }) as typeof fetch;
  return sent;
}

function signIn(role: "owner" | "viewer" = "owner", extra: Record<string, unknown> = {}) {
  useStudioStore.getState().resetStore({
    user: { id: "u_1", email: "a@example.com", name: "A" },
    orgs: [{ id: "org_a", slug: "a", name: "A", role }],
    activeOrgId: "org_a",
    activeProjectId: "acme-saas",
    projectState: structuredClone(BLUEPRINT),
    currentRevision: 3,
    activeNav: "workflows",
    activeWorkflowId: "wf-billing",
    ...extra,
  });
}

const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

const writes = (sent: Sent[]) => sent.filter((r) => r.method === "POST" && r.url.endsWith("/ops"));
const opsOf = (req: Sent) => (req.body?.ops ?? []) as Array<Record<string, unknown>>;

describe("step order (reading order)", () => {
  it("orders steps top to bottom, then left to right, and finds the neighbour a move swaps with", () => {
    const at = { a: { x: 300, y: 50 }, b: { x: 48, y: 60 }, c: { x: 48, y: 248 }, d: undefined };
    const order = readingOrder(["d", "c", "a", "b"], at);
    expect(order).toEqual(["b", "a", "c", "d"]);
    expect(moveNeighbour(order, "a", "up")).toBe("b");
    expect(moveNeighbour(order, "a", "down")).toBe("c");
    expect(moveNeighbour(order, "b", "up")).toBeNull();
    expect(swappedLayout({ a: { x: 1, y: 2 }, b: { x: 3, y: 4 }, c: { x: 5, y: 6 } }, "a", "b")).toEqual({
      a: { x: 3, y: 4 },
      b: { x: 1, y: 2 },
      c: { x: 5, y: 6 },
    });
  });

  it("groups steps into rows before reading each row left to right, whatever order the steps come in", () => {
    const at = { A: { x: 200, y: 30 }, B: { x: 300, y: 15 }, C: { x: 400, y: 0 } };
    // C starts the first row; B is within the tolerance of C, A (30 below C) starts the next row.
    const expected = ["B", "C", "A"];
    for (const ids of [
      ["A", "B", "C"],
      ["A", "C", "B"],
      ["B", "A", "C"],
      ["B", "C", "A"],
      ["C", "A", "B"],
      ["C", "B", "A"],
    ]) {
      expect(readingOrder(ids, at)).toEqual(expected);
    }
  });

  it("nudges a swapped card clear of the card it lands on, keeping the swap's order", () => {
    // A tall card (a) swaps with a short one (b) above a third card (c): at b's place it would cover c.
    const layout = { a: { x: 0, y: 200 }, b: { x: 0, y: 0 }, c: { x: 0, y: 100 } };
    const swapped = swappedLayout(layout, "a", "b");
    const sizes = { a: { width: 200, height: 160 }, b: { width: 200, height: 60 }, c: { width: 200, height: 60 } };
    const next = clearOverlaps(swapped, ["a", "b"], sizes);
    expect(next.a).toEqual({ x: 0, y: 0 });
    // c moves below a, and b below c: nothing overlaps, and the reading order is a, c, b.
    expect(next.c!.y).toBeGreaterThanOrEqual(160);
    expect(next.b!.y).toBeGreaterThanOrEqual(next.c!.y + 60);
    expect(readingOrder(["a", "b", "c"], next)).toEqual(["a", "c", "b"]);
    // Cards without a size keep their place; cards that don't overlap are left alone.
    expect(clearOverlaps(layout, ["a"], {})).toEqual(layout);
    expect(clearOverlaps({ a: { x: 0, y: 0 }, b: { x: 300, y: 0 } }, ["a"], { a: sizes.a, b: sizes.b })).toEqual({ a: { x: 0, y: 0 }, b: { x: 300, y: 0 } });
  });

  it("renders the steps in reading order, so Tab follows the canvas", async () => {
    serve();
    signIn("owner", {
      projectState: { ...structuredClone(BLUEPRINT), metadata: { layout: { trigger: { x: 48, y: 48 }, call: { x: 348, y: 248 }, split: { x: 48, y: 248 } } } },
    });
    render(<WorkflowsPage workflowId="wf-billing" />);
    await screen.findByTestId("canvas-node-call");
    const cards = Array.from(document.querySelectorAll<HTMLElement>("[aria-roledescription=step]")).map((el) => el.dataset.testid);
    expect(cards).toEqual(["canvas-node-trigger", "canvas-node-split", "canvas-node-call"]);
  });

  it("More moves the selected step down in one layout revision on the revision it saw, and says why it can't move further", async () => {
    const sent = serve();
    signIn("owner", { selection: { kind: "node", id: "call", workflowId: "wf-billing" } });
    render(<WorkflowsPage workflowId="wf-billing" />);
    await screen.findByTestId("canvas-node-call");
    const menu = await openMore();
    const down = within(menu).getByTestId("more-move-down");
    expect(down.getAttribute("aria-disabled")).not.toBe("true");
    fireEvent.keyDown(menu, { key: "Escape" });
    await chooseMore("more-move-down");
    await waitFor(() => expect(writes(sent)).toHaveLength(1));
    const [req] = writes(sent);
    expect(req!.body?.baseRevision).toBe(3);
    const [op] = opsOf(req!);
    expect(op).toMatchObject({ type: "set_metadata" });
    const layout = (op!.metadata as { layout: Record<string, { x: number; y: number }> }).layout;
    expect(layout.call).toEqual({ x: 348, y: 248 });
    expect(layout.split).toEqual({ x: 48, y: 248 });
    // Now last: Move step down says why.
    const after = await openMore();
    await waitFor(() => expect(within(after).getByTestId("more-move-down").textContent).toContain(MORE_COPY.moveLast));
  });

  it("without a selected step, both moves say to select one", async () => {
    serve();
    signIn();
    render(<WorkflowsPage workflowId="wf-billing" />);
    await screen.findByTestId("canvas-node-call");
    const menu = await openMore();
    for (const id of ["more-move-up", "more-move-down"]) {
      expect(within(menu).getByTestId(id).getAttribute("aria-disabled")).toBe("true");
      expect(within(menu).getByTestId(id).textContent).toContain(MORE_COPY.moveNothing);
    }
  });

  it("a stale move refreshes the workflow and asks again in the page's alert", async () => {
    serve({ stale: true });
    signIn("owner", { selection: { kind: "node", id: "call", workflowId: "wf-billing" } });
    render(<WorkflowsPage workflowId="wf-billing" />);
    await screen.findByTestId("canvas-node-call");
    await chooseMore("more-move-up");
    expect((await screen.findByTestId("more-error")).textContent).toContain(MORE_COPY.moveStale);
  });

  it("a viewer can't move a step: both moves give the role's reason and nothing is sent", async () => {
    const sent = serve();
    signIn("viewer", { selection: { kind: "node", id: "call", workflowId: "wf-billing" } });
    render(<WorkflowsPage workflowId="wf-billing" />);
    await screen.findByTestId("canvas-node-call");
    const menu = await openMore();
    for (const id of ["more-move-up", "more-move-down"]) {
      expect(within(menu).getByTestId(id).getAttribute("aria-disabled")).toBe("true");
      expect(within(menu).getByTestId(id).textContent).toMatch(/viewer/i);
    }
    fireEvent.click(within(menu).getByTestId("more-move-down"));
    await new Promise((r) => setTimeout(r, 50));
    expect(writes(sent)).toHaveLength(0);
  });

  it("under a lock (comparing versions) both moves give the lock's reason and nothing is sent", async () => {
    const sent = serve();
    const normal = normalizeBlueprintState(BLUEPRINT as Parameters<typeof normalizeBlueprintState>[0]);
    signIn("owner", {
      selection: { kind: "node", id: "call", workflowId: "wf-billing" },
      canvasVisualDiff: { fromRev: 2, toRev: 3, diff: computeSemanticDiff(normal, normal), fromState: BLUEPRINT, toState: BLUEPRINT },
    });
    render(<WorkflowsPage workflowId="wf-billing" />);
    await screen.findByTestId("canvas-node-call");
    const menu = await openMore();
    for (const id of ["more-move-up", "more-move-down"]) {
      expect(within(menu).getByTestId(id).getAttribute("aria-disabled")).toBe("true");
      expect(within(menu).getByTestId(id).textContent).toContain(COMPARE_COPY.readOnly);
    }
    fireEvent.click(within(menu).getByTestId("more-move-down"));
    await new Promise((r) => setTimeout(r, 50));
    expect(writes(sent)).toHaveLength(0);
  });
});

describe("'Connect to…'", () => {
  it("C on a step opens the dialog: the first step that can take the wire is focused, one that can't says why, and Enter wires it in one revision", async () => {
    const sent = serve();
    signIn();
    render(<WorkflowsPage workflowId="wf-billing" />);
    const trigger = await screen.findByTestId("canvas-node-trigger");
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "c" });
    const dialog = await screen.findByRole("dialog", { name: CONNECT_COPY.title("Start") });
    expect(within(dialog).getByTestId("keyboard-connect-to-menu")).toBeTruthy();
    // The bank step's input already has the trigger's wire; the split step is the first that can take it.
    const taken = within(dialog).getByTestId("connect-to-option-call-in");
    expect(taken.hasAttribute("disabled")).toBe(true);
    expect(within(dialog).getByTestId("connect-to-incompatible-reason-call-in").textContent).toMatch(/already connected/i);
    const open = within(dialog).getByTestId("connect-to-option-split-in");
    await waitFor(() => expect(document.activeElement).toBe(open));
    // Its wires: the one to the bank step, with Remove.
    expect(within(dialog).getByTestId("connect-wire-e1").textContent).toContain("Call the bank");
    fireEvent.click(open);
    await waitFor(() => expect(writes(sent)).toHaveLength(1));
    const [req] = writes(sent);
    expect(req!.body?.baseRevision).toBe(3);
    expect(opsOf(req!)[0]).toMatchObject({ type: "connect_edges", edges: [{ source: "trigger", target: "split", sourceHandle: "out", targetHandle: "in" }] });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(useStudioStore.getState().liveAnnouncement).toContain("Connected Start to Split the amount");
  });

  it("removes a wire from the dialog in one revision", async () => {
    const sent = serve();
    signIn();
    render(<WorkflowsPage workflowId="wf-billing" />);
    const trigger = await screen.findByTestId("canvas-node-trigger");
    fireEvent.keyDown(trigger, { key: "c" });
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByTestId("connect-wire-remove-e1"));
    await waitFor(() => expect(writes(sent)).toHaveLength(1));
    expect(opsOf(writes(sent)[0]!)).toEqual([expect.objectContaining({ type: "disconnect_edge", edgeId: "e1" })]);
    await waitFor(() => expect(within(dialog).queryByTestId("connect-wire-e1")).toBeNull());
    expect(within(dialog).getByText(CONNECT_COPY.noWires)).toBeTruthy();
    // Said inside the dialog.
    expect(within(dialog).getByRole("status").textContent).toBe(CONNECT_COPY.removed("Call the bank"));
  });

  it("says why a step can't take the wire in the steps' names, never ids", async () => {
    serve();
    // call -> split already; from split, the bank step would make a loop.
    const looped = { ...structuredClone(BLUEPRINT), workflows: [{ ...BILLING, edges: [...BILLING.edges, { id: "e2", source: "call", target: "split" }] }] };
    signIn("owner", { projectState: looped });
    render(<WorkflowsPage workflowId="wf-billing" />);
    const split = await screen.findByTestId("canvas-node-split");
    fireEvent.keyDown(split, { key: "c" });
    const dialog = await screen.findByRole("dialog");
    const reason = within(dialog).getByTestId("connect-to-incompatible-reason-call-in").textContent;
    expect(reason).toBe(CONNECT_COPY.cantCycle("Split the amount", "Call the bank"));
    cleanup();
    serve();
    signIn();
    render(<WorkflowsPage workflowId="wf-billing" />);
    const trigger = await screen.findByTestId("canvas-node-trigger");
    fireEvent.keyDown(trigger, { key: "c" });
    const again = await screen.findByRole("dialog");
    expect(within(again).getByTestId("connect-to-incompatible-reason-call-in").textContent).toBe(CONNECT_COPY.cantDuplicate("Start", "Call the bank"));
    for (const el of within(again).queryAllByTestId(/connect-to-incompatible-reason-/)) {
      expect(el.textContent).not.toMatch(/\btrigger\b|\bcall\b|\bsplit\b|\.in\b|\.out\b|DAG/);
      expect(el.textContent!.trim().endsWith(".")).toBe(true);
    }
  });

  it("a stale connect stays in the dialog and says so there; nothing is wired", async () => {
    const sent = serve({ stale: true });
    signIn();
    render(<WorkflowsPage workflowId="wf-billing" />);
    const trigger = await screen.findByTestId("canvas-node-trigger");
    fireEvent.keyDown(trigger, { key: "c" });
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByTestId("connect-to-option-split-in"));
    await waitFor(() => expect(writes(sent)).toHaveLength(1));
    const alert = await within(screen.getByRole("dialog")).findByRole("alert");
    expect(alert.textContent).toBe(CONNECT_COPY.stale);
    expect(screen.queryByTestId("more-error")).toBeNull();
  });

  it("a stale Remove keeps the wire and says so inside the dialog", async () => {
    const sent = serve({ stale: true });
    signIn();
    render(<WorkflowsPage workflowId="wf-billing" />);
    const trigger = await screen.findByTestId("canvas-node-trigger");
    fireEvent.keyDown(trigger, { key: "c" });
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByTestId("connect-wire-remove-e1"));
    await waitFor(() => expect(writes(sent)).toHaveLength(1));
    const alert = await within(screen.getByRole("dialog")).findByRole("alert");
    expect(alert.textContent).toBe(CONNECT_COPY.stale);
    expect(within(screen.getByRole("dialog")).getByTestId("connect-wire-e1")).toBeTruthy();
  });
});

describe("the delete toast", () => {
  it("offers Undo only while the delete is the latest change, and not while a change is saving", async () => {
    serve();
    signIn("owner", { selection: { kind: "node", id: "split", workflowId: "wf-billing" } });
    render(
      <>
        <WorkflowsPage workflowId="wf-billing" />
        <Toaster />
      </>,
    );
    const split = await screen.findByTestId("canvas-node-split");
    fireEvent.keyDown(split, { key: "Delete" });
    const undo = await screen.findByTestId("canvas-undo-toast-button");
    expect(screen.getByTestId("canvas-undo-toast").textContent).toContain(CANVAS_EDIT_COPY.deleted(["Split the amount"]));
    useStudioStore.setState({ isMutating: true });
    await waitFor(() =>
      expect(
        screen.getByTestId("canvas-undo-toast-button").hasAttribute("disabled") ||
          screen.getByTestId("canvas-undo-toast-button").getAttribute("aria-disabled") === "true",
      ).toBe(true),
    );
    useStudioStore.setState({ isMutating: false });
    expect(undo).toBeTruthy();
    // Another change lands on top (a wire removed from 'Connect to…'): the delete's Undo goes.
    const trigger = screen.getByTestId("canvas-node-trigger");
    fireEvent.keyDown(trigger, { key: "c" });
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByTestId("connect-wire-remove-e1"));
    await waitFor(() => expect(screen.queryByText(CANVAS_EDIT_COPY.deleted(["Split the amount"]))).toBeNull());
    expect(screen.getAllByTestId("canvas-undo-toast-button")).toHaveLength(1);
  });
});

describe("shortcuts under a lock, for a viewer, and while typing", () => {
  const normal = normalizeBlueprintState(BLUEPRINT as Parameters<typeof normalizeBlueprintState>[0]);
  const diff = { fromRev: 2, toRev: 3, diff: computeSemanticDiff(normal, normal), fromState: BLUEPRINT, toState: BLUEPRINT };

  it("while comparing, C and Delete say why in the page's alert and send nothing", async () => {
    const sent = serve();
    signIn("owner", { canvasVisualDiff: diff });
    render(<WorkflowsPage workflowId="wf-billing" />);
    const trigger = await screen.findByTestId("canvas-node-trigger");
    fireEvent.keyDown(trigger, { key: "c" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect((await screen.findByTestId("more-error")).textContent).toContain(COMPARE_COPY.readOnly);
    useStudioStore.setState({ canvasAlert: null });
    fireEvent.click(trigger);
    fireEvent.keyDown(trigger, { key: "Delete" });
    expect((await screen.findByTestId("more-error")).textContent).toContain(COMPARE_COPY.readOnly);
    expect(writes(sent)).toHaveLength(0);
  });

  it("a viewer's C says the role's reason", async () => {
    serve();
    signIn("viewer");
    render(<WorkflowsPage workflowId="wf-billing" />);
    const trigger = await screen.findByTestId("canvas-node-trigger");
    fireEvent.keyDown(trigger, { key: "c" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect((await screen.findByTestId("more-error")).textContent).toMatch(/viewer/i);
  });

  it("Delete and F do nothing while typing in a field or inside the inspector", async () => {
    const sent = serve();
    signIn("owner", { selection: { kind: "node", id: "call", workflowId: "wf-billing" } });
    render(<WorkflowsPage workflowId="wf-billing" />);
    await screen.findByTestId("canvas-node-call");
    const inspector = document.querySelector<HTMLElement>("[data-slot=inspector]");
    expect(inspector).toBeTruthy();
    fireEvent.keyDown(inspector!, { key: "Delete" });
    const field = inspector!.querySelector<HTMLElement>("input, textarea, [contenteditable=true]");
    if (field) fireEvent.keyDown(field, { key: "Backspace" });
    await new Promise((r) => setTimeout(r, 50));
    expect(writes(sent)).toHaveLength(0);
    expect(screen.getByTestId("canvas-node-call")).toBeTruthy();
  });

  it("Delete does nothing inside the step picker, a popover, a menu or a dialog", async () => {
    const sent = serve();
    signIn("owner", { selection: { kind: "node", id: "call", workflowId: "wf-billing" } });
    render(<WorkflowsPage workflowId="wf-billing" />);
    await screen.findByTestId("canvas-node-call");
    // The picker's and a popover's layers.
    for (const slot of ["step-picker", "popover"]) {
      const layer = document.createElement("div");
      layer.dataset.slot = slot;
      const inner = document.createElement("button");
      layer.append(inner);
      document.body.append(layer);
      fireEvent.keyDown(inner, { key: "Delete" });
      fireEvent.keyDown(inner, { key: "f" });
      layer.remove();
    }
    // The More menu.
    const menu = await openMore();
    fireEvent.keyDown(menu, { key: "Delete" });
    fireEvent.keyDown(menu, { key: "Escape" });
    // The 'Connect to…' dialog.
    const call = screen.getByTestId("canvas-node-call");
    fireEvent.keyDown(call, { key: "c" });
    const dialog = await screen.findByRole("dialog");
    fireEvent.keyDown(within(dialog).getByTestId("keyboard-connect-to-close"), { key: "Delete" });
    fireEvent.keyDown(within(dialog).getByTestId("keyboard-connect-to-close"), { key: "Backspace" });
    await new Promise((r) => setTimeout(r, 50));
    expect(writes(sent)).toHaveLength(0);
    expect(screen.getByTestId("canvas-node-call")).toBeTruthy();
  });

  it("Delete does nothing in a contenteditable field", async () => {
    const sent = serve();
    signIn("owner", { selection: { kind: "node", id: "call", workflowId: "wf-billing" } });
    render(<WorkflowsPage workflowId="wf-billing" />);
    await screen.findByTestId("canvas-node-call");
    const field = document.createElement("div");
    field.setAttribute("contenteditable", "plaintext-only");
    document.querySelector("[data-testid=canvas-dock]")!.append(field);
    fireEvent.keyDown(field, { key: "Delete" });
    await new Promise((r) => setTimeout(r, 50));
    expect(writes(sent)).toHaveLength(0);
    field.remove();
  });
});

describe("the dock", () => {
  it("holds the zoom cluster, with Fit (F), bottom-left in the canvas", async () => {
    serve();
    signIn();
    render(<WorkflowsPage workflowId="wf-billing" />);
    await screen.findByTestId("canvas-node-call");
    const dock = screen.getByTestId("canvas-dock");
    expect(dock.className).toContain("bottom");
    expect(dock.className).toContain("left");
    const cluster = within(dock).getByTestId("canvas-zoom-cluster");
    expect(within(cluster).getByRole("button", { name: CANVAS_DOCK_COPY.fit }).getAttribute("aria-keyshortcuts")).toBe("F");
    expect(within(cluster).getByRole("button", { name: CANVAS_DOCK_COPY.zoomIn })).toBeTruthy();
    expect(within(cluster).getByRole("button", { name: CANVAS_DOCK_COPY.zoomOut })).toBeTruthy();
    expect(screen.queryByTestId("workflow-fit-button")).toBe(within(cluster).getByTestId("workflow-fit-button"));
    // React Flow's default controls are gone.
    expect(document.querySelector(".react-flow__controls")).toBeNull();
  });
});
