// Story 13.3 (audit P0-6): the Workflows page without the pre-redesign parts. One New workflow (the empty state's, or
// the switcher's), no Connect Ports bar, no "N nodes · M edges" line and no "Traversed Edges" strip; find is ui/Input
// "Find a step"; the outline is ui/list-row with the steps by name; the page has its h1 in every state; the canvas fits
// a workflow at 100% at most, clear of the floating header.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioApp } from "../src/App.tsx";
import { CANVAS_FIT, FIT_MAX_ZOOM, FIT_TOP_PADDING } from "../src/pages/workflows/canvas-fit.ts";
import { outlineRows } from "../src/pages/workflows/step-outline.tsx";
import { useStudioStore } from "../src/store.ts";
import type { BlueprintState, WorkflowDefinition } from "../src/types.ts";
import { openMenu } from "./top-bar-helpers.ts";

const billing: WorkflowDefinition = {
  id: "wf-billing",
  name: "Billing credit top-up",
  trigger: { kind: "webhook", path: "/webhooks/stripe" },
  nodes: [
    { id: "n-start", type: "core.webhook", label: "Payment received", data: {} },
    { id: "n-pick", type: "transform.pick", label: "Pick the amount", data: { path: "amount" } },
    { id: "n-math", type: "core.math", data: {} },
  ],
  edges: [
    { id: "e1", source: "n-start", target: "n-pick", sourceHandle: "out", targetHandle: "in" },
    { id: "e2", source: "n-pick", target: "n-math", sourceHandle: "out", targetHandle: "in" },
  ],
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

function signIn(workflows: WorkflowDefinition[] | null) {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
    activeOrgId: "org_1",
    projectState: workflows ? blueprint(workflows) : null,
    activeNav: "workflows",
  });
}

const page = () => screen.getByTestId("workflows-page");

describe("Workflows page clean-up (story 13.3)", () => {
  beforeEach(() => {
    useStudioStore.getState().resetStore();
    useStudioStore.setState({ commitOps: vi.fn(async () => ({ ok: true as const })) as never });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("has one New workflow action: the empty state's, else the switcher's; no legacy button or form", async () => {
    signIn([]);
    const { unmount } = render(<StudioApp />);
    expect(within(page()).getAllByRole("button", { name: /new workflow/i })).toHaveLength(1);
    expect(screen.queryByTestId("new-workflow-button")).toBeNull();
    unmount();

    signIn([billing]);
    render(<StudioApp />);
    expect(within(page()).queryAllByRole("button", { name: /new workflow/i })).toHaveLength(0);
    expect(screen.queryByTestId("new-workflow-button")).toBeNull();
    expect(screen.queryByTestId("new-workflow-form")).toBeNull();
    const menu = await openMenu("workflow-switcher");
    expect(within(menu).getAllByRole("menuitem", { name: /new workflow/i })).toHaveLength(1);
  });

  it("has no legacy bars: no Connect Ports, no step and wire counts, no Traversed Edges strip, no native select", () => {
    signIn([billing]);
    render(<StudioApp />);
    const text = page().textContent ?? "";
    expect(text).not.toMatch(/Connect Ports|Connect Wire|Traversed Edges|\d+ nodes · \d+ edges|Outline View/);
    expect(screen.queryByTestId("canvas-wire-connector")).toBeNull();
    expect(screen.queryByTestId("canvas-edge-telemetry-bar")).toBeNull();
    expect(page().querySelector("select")).toBeNull();
  });

  it("finds a step with ui/Input 'Find a step'", () => {
    signIn([billing]);
    render(<StudioApp />);
    const find = screen.getByRole("searchbox", { name: "Find a step" });
    expect(find.getAttribute("data-slot")).toBe("input");
    fireEvent.change(find, { target: { value: "pick the" } });
    expect(useStudioStore.getState().selection).toEqual({ kind: "node", id: "n-pick", workflowId: "wf-billing" });
  });

  it("the outline is a ui/list-row list of the steps by name, never ids or types; Enter opens the step", () => {
    signIn([billing]);
    render(<StudioApp />);
    const toggle = screen.getByRole("button", { name: "Outline" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    const region = screen.getByTestId("workflow-outline-region");
    expect(within(region).getByRole("heading", { name: "Steps in Billing credit top-up" })).toBeTruthy();
    const rows = within(region).getAllByRole("option");
    expect(rows.map((r) => r.getAttribute("data-slot"))).toEqual(["list-row", "list-row", "list-row"]);
    const text = region.textContent ?? "";
    for (const id of ["n-start", "n-pick", "n-math", "core.math", "transform.pick", "[", "none (root)"]) expect(text).not.toContain(id);
    fireEvent.keyDown(rows[1]!, { key: "Enter" });
    expect(useStudioStore.getState().selection).toEqual({ kind: "node", id: "n-pick", workflowId: "wf-billing" });
  });

  it("outline rows say what a step runs after and leads to, by name; an unnamed step takes its catalog name", () => {
    const rows = outlineRows(billing, [{ type: "core.math", label: "Math", category: "logic" } as never]);
    expect(rows).toEqual([
      { id: "n-start", title: "Payment received", secondary: "Runs first · Leads to Pick the amount" },
      { id: "n-pick", title: "Pick the amount", secondary: "Runs after Payment received · Leads to Math" },
      { id: "n-math", title: "Math", secondary: "Runs after Pick the amount · Last step" },
    ]);
  });

  it("lists the steps in run order, whatever order they are stored in", () => {
    const stored = { ...billing, nodes: [...billing.nodes].reverse() };
    expect(outlineRows(stored, []).map((r) => r.id)).toEqual(["n-start", "n-pick", "n-math"]);
  });

  it("has the page's h1 while loading, when empty and on the canvas", () => {
    for (const workflows of [null, [], [billing]]) {
      signIn(workflows);
      const { unmount } = render(<StudioApp />);
      const h1s = within(page()).getAllByRole("heading", { level: 1 });
      expect(h1s.map((h) => h.textContent)).toEqual(["Workflows"]);
      unmount();
    }
  });

  it("fits a workflow at 100% at most, clear of the floating header", () => {
    expect(FIT_MAX_ZOOM).toBe(1);
    expect(CANVAS_FIT.maxZoom).toBe(1);
    expect(CANVAS_FIT.padding.top).toBe(`${FIT_TOP_PADDING}px`);
    expect(FIT_TOP_PADDING).toBeGreaterThanOrEqual(64);
  });
});
