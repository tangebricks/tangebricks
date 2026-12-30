// Story 9.9 (R9): the Workflows header's More menu. Each item works and says why when it can't; writes are one commitOps
// batch on the revision More saw (a stale base refreshes and is refused); delete workflow asks first and undoes through
// the stored inverse; 'Run for real in preview' names the steps that really send; comparing and a suggested change's
// preview are read-only in the store (owner decision 2026-12-08), on every page.
import { computeSemanticDiff, createEmptyBlueprint, normalizeBlueprintState } from "@tangebricks/blueprint";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { errorText } from "../src/copy/errors.ts";
import { COMPARE_COPY, MORE_COPY, REPLAY_COPY } from "../src/copy/workflows.ts";
import { WorkflowsPage } from "../src/pages/workflows/index.tsx";
import { CompareStrip } from "../src/shell/compare-strip.tsx";
import { canvasLock, useStudioStore } from "../src/store.ts";
import { applyStudioOps } from "../src/types.ts";
import { Toaster } from "../src/ui/toast.tsx";
import type { BlueprintState, WorkflowDefinition } from "../src/types.ts";
import { chooseMore, openMore } from "./top-bar-helpers.ts";

const BILLING: WorkflowDefinition = {
  id: "wf-billing",
  name: "Billing",
  trigger: { kind: "manual" },
  nodes: [
    { id: "trigger", type: "trigger.manual", label: "Start", data: {} },
    { id: "call", type: "core.http_request", label: "Call the bank", data: { url: "https://bank.example/charge", method: "post" } },
  ],
  edges: [{ id: "e1", source: "trigger", target: "call" }],
};
const DIGEST: WorkflowDefinition = { id: "wf-digest", name: "Digest", trigger: { kind: "manual" }, nodes: [], edges: [] };
const BLUEPRINT: BlueprintState = { ...createEmptyBlueprint("acme-saas"), workflows: [BILLING, DIGEST] };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

interface Sent {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
}

/** A server that applies ops (refusing a stale base when asked), answers runs, and records every request. */
function serve(options: { stale?: boolean; runFails?: boolean; failAfter?: number } = {}): Sent[] {
  const sent: Sent[] = [];
  let state = structuredClone(BLUEPRINT);
  let revision = 3;
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    sent.push({ url, method, body });
    if (method === "POST" && url.endsWith("/ops")) {
      if (options.failAfter !== undefined && revision - 3 >= options.failAfter) {
        return json(
          { error: { code: "VALIDATION_FAILED", issues: [{ code: "RESTORE_NOT_ALLOWED", path: "ops.op.restore", message: "no stored inverse" }] } },
          422,
        );
      }
      if (options.stale && body?.baseRevision !== undefined) {
        return json({ error: { code: "CONFLICT", message: "stale", currentRevision: revision + 1, currentState: state } }, 409);
      }
      state = applyStudioOps(state, body?.ops as Array<Record<string, unknown>>);
      revision += 1;
      return json({ project: "acme-saas", revision, parentRevision: revision - 1, state, semanticHash: `h${revision}`, readiness: { needs: [] } });
    }
    if (method === "POST" && url.includes("/workflows/") && url.endsWith("/runs")) {
      if (options.runFails) return json({ error: { code: "RUN_NOT_FOUND", message: "gone" } }, 404);
      return json({ runId: "run_real", status: "succeeded", runStatus: "succeeded", durationMs: 12, stepEvents: [] });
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
const item = (menu: HTMLElement, id: string) => within(menu).getByTestId(id);

describe("the store's canvas lock (owner decision 2026-12-08)", () => {
  const normal = normalizeBlueprintState(BLUEPRINT as Parameters<typeof normalizeBlueprintState>[0]);
  const diff = { fromRev: 2, toRev: 3, diff: computeSemanticDiff(normal, normal), fromState: BLUEPRINT, toState: BLUEPRINT };

  it("refuses writes, undo and redo while comparing or previewing a suggested change on the Workflows page", async () => {
    const sent = serve();
    signIn("owner", { canvasVisualDiff: diff });
    expect(canvasLock(useStudioStore.getState())).toBe("compare");
    const res = await useStudioStore.getState().commitOps([{ opId: "x", type: "rename_workflow", workflowId: "wf-billing", name: "New" }]);
    expect(res).toMatchObject({ ok: false, error: COMPARE_COPY.readOnly });
    await useStudioStore.getState().undoLastBatch();
    await useStudioStore.getState().redoLastBatch();
    useStudioStore.setState({ activeProposalId: "prop_1" });
    expect(canvasLock(useStudioStore.getState())).toBe("proposal");
    expect(await useStudioStore.getState().commitOps([{ opId: "y", type: "rename_workflow", workflowId: "wf-billing", name: "New" }])).toMatchObject({
      ok: false,
      error: COMPARE_COPY.proposalReadOnly,
    });
    expect(writes(sent)).toHaveLength(0);
  });

  it("holds on every page: a Bricks change during a compare is refused, and the strip says the project moved on", async () => {
    const sent = serve();
    signIn("owner", { canvasVisualDiff: diff, activeNav: "bricks", currentRevision: 5 });
    expect(canvasLock(useStudioStore.getState())).toBe("compare");
    const res = await useStudioStore.getState().commitOps([{ opId: "x", type: "remove_brick", brickId: "cron-alarms" }]);
    expect(res).toMatchObject({ ok: false, error: COMPARE_COPY.readOnly });
    expect(writes(sent)).toHaveLength(0);
    // Off the Workflows page the refusal is not the canvas's alert.
    expect(useStudioStore.getState().canvasAlert).toBeNull();
    const onExit = vi.fn();
    render(<CompareStrip fromRev={2} toRev={3} currentRevision={5} onExit={onExit} />);
    expect(screen.getByTestId("compare-strip").textContent).toContain(COMPARE_COPY.stripBody);
    expect(screen.getByTestId("compare-head-moved").textContent).toContain(COMPARE_COPY.headMoved(3, 5));
    fireEvent.click(screen.getByTestId("compare-strip-exit"));
    expect(onExit).toHaveBeenCalledOnce();
  });

  it("the strip says nothing about moving on while the compared version is the latest", () => {
    render(<CompareStrip fromRev={2} toRev={3} currentRevision={3} onExit={() => {}} />);
    expect(screen.queryByTestId("compare-head-moved")).toBeNull();
  });

  it("the canvas banner flags a head that moved past the compared version", async () => {
    serve();
    signIn("owner", { canvasVisualDiff: diff, currentRevision: 4 });
    render(<WorkflowsPage workflowId="wf-billing" />);
    expect((await screen.findByTestId("compare-head-moved")).textContent).toContain(COMPARE_COPY.headMoved(3, 4));
  });

  it("an undo while comparing says it is read-only in the page's one alert", async () => {
    const sent = serve();
    signIn("owner", { canvasVisualDiff: diff });
    render(<WorkflowsPage workflowId="wf-billing" />);
    await screen.findByTestId("canvas-node-call");
    await act(async () => {
      await useStudioStore.getState().undoLastBatch();
    });
    expect((await screen.findByTestId("more-error")).textContent).toContain(COMPARE_COPY.readOnly);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(writes(sent)).toHaveLength(0);
  });

  it("Ctrl+V while comparing is refused with the read-only sentence", async () => {
    const sent = serve();
    signIn("owner", { canvasVisualDiff: diff });
    render(<WorkflowsPage workflowId="wf-billing" />);
    await screen.findByTestId("canvas-node-call");
    fireEvent.keyDown(window, { key: "v", ctrlKey: true });
    expect((await screen.findByTestId("more-error")).textContent).toContain(COMPARE_COPY.readOnly);
    expect(writes(sent)).toHaveLength(0);
  });

  it("the Delete key and More's writes send nothing while comparing", async () => {
    const sent = serve();
    signIn("owner", { canvasVisualDiff: diff, selection: { kind: "node", id: "call", workflowId: "wf-billing" } });
    render(<WorkflowsPage workflowId="wf-billing" />);
    await screen.findByTestId("canvas-node-call");
    fireEvent.keyDown(window, { key: "Delete" });
    const menu = await openMore();
    for (const id of ["more-autolayout", "more-paste", "more-delete", "more-run-real"]) expect(item(menu, id).getAttribute("aria-disabled")).toBe("true");
    expect(item(menu, "more-delete").textContent).toContain(MORE_COPY.deleteDuringCompare);
    expect(item(menu, "more-compare").textContent).toContain(MORE_COPY.compareExit);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writes(sent)).toHaveLength(0);
  });
});

describe("More", () => {
  it("says why each item can't run for a viewer, and keeps Compare", async () => {
    serve();
    signIn("viewer");
    render(<WorkflowsPage workflowId="wf-billing" />);
    const menu = await openMore();
    for (const id of ["more-rename", "more-autolayout", "more-copy", "more-paste", "more-pinned", "more-run-real", "more-rerun", "more-delete"]) {
      expect(item(menu, id).getAttribute("aria-disabled")).toBe("true");
    }
    expect(item(menu, "more-compare").getAttribute("aria-disabled")).not.toBe("true");
    expect(item(menu, "more-delete").textContent).toContain("Viewers can't");
  });

  it("auto-layout is one set_metadata on the revision More saw; a stale base refreshes and shows one alert", async () => {
    const sent = serve({ stale: true });
    signIn();
    render(<WorkflowsPage workflowId="wf-billing" />);
    await chooseMore("more-autolayout");
    const alert = await screen.findByTestId("more-error");
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain(errorText("CONFLICT"));
    expect(writes(sent)[0]?.body).toMatchObject({ baseRevision: 3, ops: [{ type: "set_metadata" }] });
    expect(screen.getAllByTestId("more-error")).toHaveLength(1);
    await waitFor(() => expect(document.activeElement?.getAttribute("data-testid")).toBe("workflow-more-button"));
  });

  it("delete workflow asks first, removes it, opens the next one, and Ctrl+Z sends the stored inverse", async () => {
    const sent = serve();
    signIn();
    render(<WorkflowsPage workflowId="wf-billing" />);
    await chooseMore("more-delete");
    const confirm = await screen.findByTestId("more-confirm");
    expect(confirm.textContent).toContain(MORE_COPY.deleteConfirmTitle("Billing"));
    expect(writes(sent)).toHaveLength(0);
    await userEvent.setup().click(within(confirm).getByTestId("more-confirm-go"));
    await waitFor(() => expect(useStudioStore.getState().projectState?.workflows.map((w) => w.id)).toEqual(["wf-digest"]));
    expect(writes(sent)[0]?.body).toMatchObject({ baseRevision: 3, ops: [{ type: "remove_workflow", workflowId: "wf-billing" }] });
    expect(useStudioStore.getState().activeWorkflowId).toBe("wf-digest");

    expect(await useStudioStore.getState().undoLastBatch()).toMatchObject({ ok: true });
    const undo = writes(sent)[1]?.body?.ops as Array<Record<string, unknown>>;
    expect(undo).toEqual([
      expect.objectContaining({ type: "add_workflow", restore: true, workflow: expect.objectContaining({ id: "wf-billing", name: "Billing" }) }),
    ]);
    expect(useStudioStore.getState().projectState?.workflows.map((w) => w.id)).toContain("wf-billing");
  });

  it("Cancel on the delete confirm sends nothing and puts focus back on More", async () => {
    const sent = serve();
    signIn();
    render(<WorkflowsPage workflowId="wf-billing" />);
    await chooseMore("more-delete");
    await userEvent.setup().click(await screen.findByTestId("more-confirm-cancel"));
    expect(screen.queryByTestId("more-confirm")).toBeNull();
    await waitFor(() => expect(document.activeElement?.getAttribute("data-testid")).toBe("workflow-more-button"));
    expect(writes(sent)).toHaveLength(0);
  });

  it("Run for real in preview names the steps that send, then runs for real in preview", async () => {
    const sent = serve();
    signIn();
    render(<WorkflowsPage workflowId="wf-billing" />);
    await chooseMore("more-run-real");
    const confirm = await screen.findByTestId("more-confirm");
    expect(
      within(confirm)
        .getAllByTestId("more-confirm-step")
        .map((li) => li.textContent),
    ).toEqual(["Call the bank"]);
    await userEvent.setup().click(within(confirm).getByTestId("more-confirm-go"));
    await waitFor(() => expect(sent.some((r) => r.url.endsWith("/workflows/wf-billing/runs"))).toBe(true));
    expect(sent.find((r) => r.url.endsWith("/workflows/wf-billing/runs"))?.body).toMatchObject({
      mode: "run",
      env: "preview",
      usePinnedOutputs: false,
      connectionSteps: ["call"],
    });
  });

  it("Run for real never uses pinned data, even with Use pinned data on", async () => {
    const sent = serve();
    signIn("owner", { usePinnedData: true });
    render(<WorkflowsPage workflowId="wf-billing" />);
    await chooseMore("more-run-real");
    await userEvent.setup().click(within(await screen.findByTestId("more-confirm")).getByTestId("more-confirm-go"));
    await waitFor(() => expect(sent.some((r) => r.url.endsWith("/workflows/wf-billing/runs"))).toBe(true));
    expect(sent.find((r) => r.url.endsWith("/workflows/wf-billing/runs"))?.body).toMatchObject({ usePinnedOutputs: false });
  });

  it("a confirm is a labelled group with focus on Cancel", async () => {
    serve();
    signIn();
    render(<WorkflowsPage workflowId="wf-billing" />);
    await chooseMore("more-run-real");
    const confirm = await screen.findByTestId("more-confirm");
    expect(confirm.getAttribute("role")).toBe("group");
    expect(confirm.getAttribute("aria-label")).toBeTruthy();
    await waitFor(() => expect(document.activeElement?.getAttribute("data-testid")).toBe("more-confirm-cancel"));
  });

  it("switching workflows drops an open Run for real confirm", async () => {
    serve();
    signIn();
    const view = render(<WorkflowsPage workflowId="wf-billing" />);
    await chooseMore("more-run-real");
    expect(await screen.findByTestId("more-confirm")).toBeTruthy();
    act(() => useStudioStore.setState({ activeWorkflowId: "wf-digest" }));
    view.rerender(<WorkflowsPage workflowId="wf-digest" />);
    await waitFor(() => expect(screen.queryByTestId("more-confirm")).toBeNull());
  });

  it("the delete toast's Undo shows a refused undo in the page's one alert", async () => {
    const sent = serve({ failAfter: 1 });
    signIn("owner", { selection: { kind: "node", id: "call", workflowId: "wf-billing" } });
    // Story 9.10: the delete toast is the ui/ toast, shown by the app's Toaster.
    render(
      <>
        <WorkflowsPage workflowId="wf-billing" />
        <Toaster />
      </>,
    );
    await screen.findByTestId("canvas-node-call");
    fireEvent.keyDown(window, { key: "Delete" });
    fireEvent.click(await screen.findByTestId("canvas-undo-toast-button"));
    const alert = await screen.findByTestId("more-error");
    const squash = (text: string | null | undefined) => (text ?? "").replace(/\s/g, "");
    expect(squash(alert.textContent)).toContain(squash(errorText("VALIDATION_FAILED")));
    expect(alert.textContent).toContain("ops.op.restore");
    expect(writes(sent)).toHaveLength(2);
    await waitFor(() => expect(screen.queryByTestId("canvas-undo-toast")).toBeNull());
  });

  it("a stale Ctrl+V asks for the paste again in the page's one alert", async () => {
    const sent = serve({ stale: true });
    signIn("owner", { selection: { kind: "node", id: "call", workflowId: "wf-billing" } });
    render(<WorkflowsPage workflowId="wf-billing" />);
    await screen.findByTestId("canvas-node-call");
    fireEvent.keyDown(window, { key: "c", ctrlKey: true });
    fireEvent.keyDown(window, { key: "v", ctrlKey: true });
    expect((await screen.findByTestId("more-error")).textContent).toContain(MORE_COPY.pasteStale);
    expect(writes(sent)[0]?.body).toMatchObject({ baseRevision: 3 });
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("a failed real run shows the copy module's sentence in the alert", async () => {
    serve({ runFails: true });
    signIn();
    render(<WorkflowsPage workflowId="wf-billing" />);
    await chooseMore("more-run-real");
    await userEvent.setup().click(within(await screen.findByTestId("more-confirm")).getByTestId("more-confirm-go"));
    expect((await screen.findByTestId("more-error")).textContent).toContain(errorText("RUN_NOT_FOUND"));
  });

  it("on a production page, real runs and reruns say they use preview", async () => {
    serve();
    signIn();
    useStudioStore.setState((s) => ({ view: { ...s.view, environment: "production" } }));
    render(<WorkflowsPage workflowId="wf-billing" />);
    const menu = await openMore();
    expect(item(menu, "more-run-real").textContent).toContain(MORE_COPY.runRealProduction);
    expect(item(menu, "more-rerun").textContent).toContain(REPLAY_COPY.rerunPreviewOnly);
  });

  it("Rerun from step says to pick a run when nothing is replayed", async () => {
    serve();
    signIn();
    render(<WorkflowsPage workflowId="wf-billing" />);
    const menu = await openMore();
    expect(item(menu, "more-rerun").textContent).toContain(REPLAY_COPY.rerunNoReplay);
  });

  it("Rename opens the bar's name field; copy is disabled until a step is selected", async () => {
    serve();
    signIn();
    render(<WorkflowsPage workflowId="wf-billing" />);
    const menu = await openMore();
    expect(item(menu, "more-copy").textContent).toContain(MORE_COPY.copyNothing);
    expect(item(menu, "more-paste").textContent).toContain(MORE_COPY.pasteNothing);
    await userEvent.setup().click(item(menu, "more-rename"));
    expect(await screen.findByTestId("workflow-name-field")).toBeTruthy();
  });
});
