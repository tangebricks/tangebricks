import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmptyBlueprint } from "@tangebricks/blueprint";
import { ProposalPreviewStrip } from "../src/shell/proposal-preview-strip.tsx";
import { NO_CHANGES, RISKY_EMPTY, describeAcceptRefusal, staleSuggestion } from "../src/copy/changes.ts";
import {
  AcceptRefusedError,
  proposalsKey,
  readChosenChanges,
  useAcceptSelectedProposal,
  useProposals,
  useReviewSaving,
  writeChosenChanges,
} from "../src/data/proposals.ts";
import { DEFAULT_VIEW, hrefForState, inboxSearchSchema, registerStudioHistory, registerStudioNavigator, viewFromSearch } from "../src/navigation.ts";
import type { StudioNavigationState } from "../src/navigation.ts";
import { canvasWorkflowOf, changeRows, touchedObjects, valueText } from "../src/pages/inbox/changes.ts";
import { InboxDetail, acceptLabel } from "../src/pages/inbox/detail.tsx";
import { InboxPage } from "../src/pages/inbox/index.tsx";
import { inboxItems, inboxRow, isRisky, riskTag } from "../src/pages/inbox/items.ts";
import { useStudioStore } from "../src/store.ts";
import type { ProposalRecord, StudioOrgRole } from "../src/types.ts";

// Story 8.4: suggested change review in Inbox. The changes as diff rows grouped by object, the facts strip and the
// callout, the floating action bar naming the revision, accept selected (the partial accept's `opIds`), a refused partial
// accept (its plain reasons, the code only in Details), the Risky tag and the risky filter (from the server's risk), the
// viewer's disabled checkboxes and actions with the reason, Show on canvas, and the way back from the canvas.

// The Inbox page is rendered without a router here: its navigation is a spy.
const navigateSpy = vi.fn();
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => navigateSpy,
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  navigateSpy.mockReset();
  // the review draft (the chosen changes) is kept per tab
  window.sessionStorage.clear();
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
const withClient = (client: QueryClient) =>
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };

const WORKFLOW = {
  id: "wf-billing",
  name: "Invoice Billing Flow",
  nodes: [
    { id: "node-trigger", type: "trigger.manual", label: "Manual Trigger", data: {} },
    { id: "node-pick", type: "transform.pick", label: "Pick Invoice Title", data: { path: "title" } },
    { id: "node-total", type: "transform.pick", label: "Pick Total", data: { path: "total" } },
  ],
  edges: [{ id: "edge-1", source: "node-trigger", target: "node-pick" }],
};

/** A pending suggestion with 3 changes in 2 objects: two steps of a workflow and a new data table. */
function threeChanges(over: Partial<ProposalRecord> = {}): ProposalRecord {
  return {
    proposalId: "prop_3",
    project: "acme",
    baseRev: 13,
    actor: { type: "agent", id: "agent:claude-code", client: "Claude Code" },
    ops: [
      { opId: "op-a", type: "update_node", workflowId: "wf-billing", nodeId: "node-pick", data: { path: "invoice.number" } },
      { opId: "op-b", type: "update_node", workflowId: "wf-billing", nodeId: "node-total", data: { path: "invoice.total" } },
      { opId: "op-c", type: "add_entity", entity: { name: "invoices", fields: [{ name: "number", type: "text" }] } },
    ],
    summary: "Pick the invoice number and total\nI read the billing brief.",
    plainSummary: "Changes 2 steps in Invoice Billing Flow and adds the data table invoices.",
    plainSummaryDetails: [],
    risk: { level: "normal", reasons: [] },
    status: "pending",
    diff: {
      identity: null,
      bricks: { added: [], removed: [], updated: [] },
      entities: { added: [], removed: [], updated: [] },
      workflows: {
        added: [],
        removed: [],
        updated: [
          {
            id: "wf-billing",
            name: "Invoice Billing Flow",
            nodesAdded: [],
            nodesRemoved: [],
            nodesUpdated: [
              { id: "node-pick", before: WORKFLOW.nodes[1], after: { ...WORKFLOW.nodes[1], data: { path: "invoice.number" } } },
              { id: "node-total", before: WORKFLOW.nodes[2], after: { ...WORKFLOW.nodes[2], data: { path: "invoice.total" } } },
            ],
            edgesAdded: [],
            edgesRemoved: [],
          },
        ],
      },
      secretRefs: { added: [], removed: [], updated: [] },
      isEmpty: false,
    },
    proposedState: { project: "acme", workflows: [WORKFLOW], entities: [], bricks: [] },
    proposedReadiness: {},
    createdAt: "2026-12-05T10:00:00.000Z",
    ...over,
  } as unknown as ProposalRecord;
}

function setRole(role: StudioOrgRole, revision = 13) {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "a@example.com", name: "A" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
    activeProjectId: "acme",
  });
  useStudioStore.setState({ projectState: { project: "acme" } as never, currentRevision: revision });
}

function renderDetail(p: ProposalRecord, onShowOnCanvas?: (wf: string) => void) {
  const client = newClient();
  const view = render(
    <InboxDetail key={p.proposalId} project="acme" proposal={p} userId="usr_1" now={Date.parse("2026-12-05T10:02:00.000Z")} onShowOnCanvas={onShowOnCanvas} />,
    {
      wrapper: withClient(client),
    },
  );
  return { client, view };
}

const checkboxes = () => within(screen.getByTestId("inbox-detail-changes")).getAllByRole("checkbox");
const rowCheckbox = (name: RegExp) => within(screen.getByTestId("inbox-detail-changes")).getByRole("checkbox", { name });

describe("the changes as diff rows, grouped by the object they touch", () => {
  it("one row per change (op), under its workflow or data table, with plain names and before -> after", () => {
    const rows = changeRows(threeChanges());
    expect(rows.map((r) => [r.id, r.kind, `${r.object.type} ${r.object.name}`, r.type, r.name])).toEqual([
      ["op-a", "changed", "Workflow Invoice Billing Flow", "Step", "Pick Invoice Title"],
      ["op-b", "changed", "Workflow Invoice Billing Flow", "Step", "Pick Total"],
      ["op-c", "added", "Data table invoices", "Data table", "Add"],
    ]);
    expect(rows[0]).toMatchObject({ before: '{"path":"title"}', after: '{"path":"invoice.number"}' });
    expect(rows[2]).toMatchObject({ after: "number" });
    expect(touchedObjects(rows)).toEqual([
      { type: "Workflow", name: "Invoice Billing Flow" },
      { type: "Data table", name: "invoices" },
    ]);
    expect(canvasWorkflowOf(threeChanges())).toBe("wf-billing");
    expect(canvasWorkflowOf(threeChanges({ ops: [{ opId: "x", type: "enable_brick", brickId: "email" }] as never }))).toBeNull();
  });

  it("names steps, connections and bricks in plain words, and puts long values on several lines", () => {
    const p = threeChanges({
      ops: [
        { opId: "1", type: "add_node", workflowId: "wf-billing", node: { id: "n-mail", type: "email.send", data: {} } },
        { opId: "2", type: "connect_edges", workflowId: "wf-billing", edges: [{ id: "e2", source: "node-pick", target: "n-mail" }] },
        { opId: "3", type: "remove_node", workflowId: "wf-billing", nodeId: "node-total" },
        { opId: "4", type: "configure_brick", brickId: "credit-wallet", config: { lowBalance: 50 } },
        { opId: "5", type: "remove_entity", name: "notes" },
      ] as never,
    });
    const rows = changeRows(p);
    expect(rows.map((r) => `${r.kind} | ${r.object.type} ${r.object.name} | ${r.type} ${r.name}`)).toEqual([
      "added | Workflow Invoice Billing Flow | Step Email send",
      "added | Workflow Invoice Billing Flow | Connection Pick Invoice Title to Email send",
      "removed | Workflow Invoice Billing Flow | Step Pick Total",
      "changed | Brick Credit wallet | Settings lowBalance",
      "removed | Data table notes | Data table Remove",
    ]);
    expect(valueText({ a: 1 })).toBe('{"a":1}');
    expect(valueText({ long: "x".repeat(80) })).toContain("\n");
    expect(valueText(undefined)).toBeUndefined();
  });
});

describe("the detail: plain summary, facts strip, callout, grouped rows and the action bar", () => {
  beforeEach(() => setRole("builder"));

  it("shows the server's plain summary, the facts and the callout, and rows under 2 object headings with checkboxes", () => {
    renderDetail(threeChanges());
    expect(screen.getByTestId("inbox-detail-plain-summary").textContent).toBe("Changes 2 steps in Invoice Billing Flow and adds the data table invoices.");
    expect(screen.getByTestId("inbox-detail-summary").textContent).toContain("I read the billing brief.");
    expect(screen.getByTestId("inbox-fact-changes").textContent).toBe("3 changes");
    expect(screen.getByTestId("inbox-fact-objects").textContent).toBe("Invoice Billing Flow workflow, invoices data table");
    expect(screen.getByTestId("inbox-fact-base").textContent).toBe("Revision 13");
    expect(screen.queryByTestId("inbox-detail-stale")).toBeNull();
    expect(screen.getByTestId("inbox-fact-risk").textContent).toBe("Normal");
    expect(screen.getByTestId("inbox-fact-after").textContent).toBe("Revision 14, not live until you deploy");
    expect(screen.getByTestId("inbox-detail-callout").textContent).toContain("Nothing changes until you accept.");
    expect(screen.queryByTestId("inbox-detail-risk")).toBeNull();
    const groups = Array.from(screen.getByTestId("inbox-detail-changes").querySelectorAll("[data-slot=diff-group]"));
    expect(groups.map((g) => g.getAttribute("aria-label"))).toEqual(["Workflow Invoice Billing Flow", "Data table invoices"]);
    // 3 row checkboxes and 2 select-alls, all checked at first
    expect(checkboxes()).toHaveLength(5);
    for (const box of checkboxes()) expect(box.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("inbox-accept-all").textContent).toBe("Accept all 3 changes as revision 14");
    expect(screen.getByRole("region", { name: "Review this suggested change" }).textContent).toContain("3 of 3 changes chosen");
  });

  it("accept selected: 2 of 3 chosen, the bar names the revision, and the accept sends those opIds", async () => {
    const bodies: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      bodies.push(String(init?.body));
      return json({
        revision: 14,
        state: {},
        semanticHash: "h",
        readiness: {},
        proposal: threeChanges({ status: "partially_accepted", acceptedRev: 14, acceptedOpIds: ["op-a", "op-c"] }),
      });
    });
    renderDetail(threeChanges());
    fireEvent.click(rowCheckbox(/Pick Total/));
    expect(screen.getByRole("region", { name: "Review this suggested change" }).textContent).toContain("2 of 3 changes chosen");
    const selected = screen.getByTestId("inbox-accept-selected");
    expect(selected.textContent).toBe("Accept 2 changes as revision 14");
    expect(selected.getAttribute("data-variant")).toBe("primary");
    // Accept all stays offered, as a secondary action
    expect(screen.getByTestId("inbox-accept-all").textContent).toBe("Accept all 3");
    expect(screen.getByTestId("inbox-accept-all").getAttribute("data-variant")).toBe("secondary");
    fireEvent.click(selected);
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(JSON.parse(bodies[0]!)).toEqual({ opIds: ["op-a", "op-c"] });
  });

  it("with no change chosen the accept is disabled and the bar says why", () => {
    renderDetail(threeChanges());
    fireEvent.click(within(screen.getByTestId("inbox-detail-changes")).getByRole("checkbox", { name: /Select all 2 changes in Workflow/ }));
    fireEvent.click(rowCheckbox(/^Added\s*Data table\s*Add$/));
    const selected = screen.getByTestId("inbox-accept-selected");
    expect(selected.getAttribute("aria-disabled")).toBe("true");
    expect(selected.textContent).toBe("Accept 0 changes as revision 14");
    expect(screen.getByRole("region", { name: "Review this suggested change" }).textContent).toContain("Choose at least one change to accept.");
  });

  it("a refused partial accept: the plain reason and the need it would add, the code only in a collapsed Details; the item stays", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      json(
        {
          error: {
            code: "VALIDATION_FAILED",
            message: "Node n-mail is not reachable",
            issues: [{ code: "orphan_node", path: "workflows.wf-billing.nodes.node-total", message: "Node node-total is not reachable" }],
          },
        },
        422,
      ),
    );
    renderDetail(threeChanges());
    fireEvent.click(rowCheckbox(/Pick Invoice Title/));
    fireEvent.click(screen.getByTestId("inbox-accept-selected"));
    const error = await screen.findByTestId("inbox-detail-error");
    expect(error.getAttribute("role")).toBe("alert");
    expect(error.textContent).toContain("Accepting only the chosen changes would leave your app broken.");
    expect(screen.getByTestId("inbox-detail-error-reasons").textContent).toBe('The step "Pick Total" isn\'t connected to the trigger.');
    const details = error.querySelector("details")!;
    expect(details.open).toBe(false);
    expect(details.querySelector("summary")!.textContent).toBe("Details");
    expect(details.querySelector("code")!.textContent).toBe("VALIDATION_FAILED\norphan_node at workflows.wf-billing.nodes.node-total");
    // the code is never in the visible sentence
    expect(error.querySelector("[data-slot=callout] p")!.textContent).not.toContain("VALIDATION_FAILED");
    expect(screen.getByTestId("inbox-detail").getAttribute("data-status")).toBe("pending");
    // review fix: the refusal stays in view while the choice is adjusted...
    fireEvent.click(rowCheckbox(/Pick Invoice Title/));
    expect(screen.getByTestId("inbox-detail-error-reasons").textContent).toBe('The step "Pick Total" isn\x27t connected to the trigger.');
    // ...and goes on the next accept attempt (this one, of all changes, is refused as a whole)
    fireEvent.click(screen.getByTestId("inbox-accept-all"));
    await waitFor(() => expect(screen.getByTestId("inbox-detail-error").textContent).toContain("Accepting these changes would leave your app broken."));
    expect(screen.getByTestId("inbox-detail-error").textContent).not.toContain("Accepting only the chosen changes");
  });

  it("a risky item shows the Risky tag and the server's reasons", () => {
    renderDetail(threeChanges({ risk: { level: "risky", reasons: ["It removes the step Pick Total", "It changes how money moves"] } }));
    expect(screen.getByTestId("inbox-fact-risk").textContent).toBe("Risky");
    expect(screen.getByTestId("inbox-fact-risk").getAttribute("data-level")).toBe("risky");
    const callout = screen.getByTestId("inbox-detail-risk");
    expect(callout.textContent).toContain("Review this one with care.");
    expect(Array.from(callout.querySelectorAll("li")).map((li) => li.textContent)).toEqual(["It removes the step Pick Total", "It changes how money moves"]);
  });

  it("Show on canvas hands the page the workflow to preview on; a done item has no actions and says what happened", () => {
    const show = vi.fn();
    const { view } = renderDetail(threeChanges(), show);
    fireEvent.click(screen.getByTestId("inbox-show-on-canvas"));
    expect(show).toHaveBeenCalledWith("wf-billing");
    const done = threeChanges({ status: "partially_accepted", acceptedRev: 14, acceptedOpIds: ["op-a", "op-c"] });
    view.rerender(<InboxDetail key="prop_3" project="acme" proposal={done} userId="usr_1" now={0} onShowOnCanvas={show} />);
    expect(screen.getByTestId("inbox-detail-outcome").textContent).toContain("Partly accepted");
    expect(screen.getByTestId("inbox-detail-outcome").textContent).toContain("2 of 3 changes");
    expect(screen.getByTestId("inbox-detail-outcome").textContent).toContain("as revision 14");
    expect(screen.queryByTestId("inbox-show-on-canvas")).toBeNull();
    expect(screen.queryByTestId("inbox-detail-callout")).toBeNull();
    expect(screen.queryByRole("region", { name: "Review this suggested change" })).toBeNull();
    expect(within(screen.getByTestId("inbox-detail-changes")).queryAllByRole("checkbox")).toHaveLength(0);
    expect(screen.getByTestId("inbox-detail-announcement").textContent).toBe("Partly accepted. Revision 14 created.");
  });

  it("names the revision only once the project has loaded", () => {
    expect(acceptLabel(2, 3, 14)).toBe("Accept 2 changes as revision 14");
    expect(acceptLabel(3, 3, 14)).toBe("Accept all 3 changes as revision 14");
    expect(acceptLabel(1, 1, null)).toBe("Accept 1 change");
    useStudioStore.setState({ projectState: null });
    renderDetail(threeChanges());
    expect(screen.getByTestId("inbox-accept-all").textContent).toBe("Accept all 3 changes");
    expect(screen.getByTestId("inbox-fact-after").textContent).toBe("A new revision, not live until you deploy");
  });
});

describe("a viewer (AD-13)", () => {
  it("sees the checkboxes and every action disabled, with the role helper's reason said once, in the bar", () => {
    setRole("viewer");
    renderDetail(threeChanges());
    const reason = "Viewers can't accept or reject suggested changes. Ask an owner, admin or builder.";
    for (const box of checkboxes()) expect(box.hasAttribute("data-disabled")).toBe(true);
    // review fix: no second copy above the changes; every checkbox is described by the bar's status line
    expect(screen.getByTestId("inbox-detail-changes").querySelector("[data-slot=diff-list-reason]")).toBeNull();
    // (the buttons keep a hidden copy for their tooltips)
    expect(screen.getAllByText(reason).filter((el) => !el.closest("[hidden]"))).toHaveLength(1);
    const bar = screen.getByRole("region", { name: "Review this suggested change" });
    const status = bar.querySelector("[data-slot=action-bar-status]")!;
    expect(status.textContent).toBe(reason);
    for (const box of checkboxes()) expect(box.getAttribute("aria-describedby")).toBe(status.id);
    for (const id of ["inbox-accept-all", "inbox-reject"]) {
      const button = screen.getByTestId(id);
      expect(button.getAttribute("aria-disabled")).toBe("true");
      expect(button.getAttribute("aria-describedby")?.split(" ")).toContain(status.id);
    }
  });
});

describe("the list: Risky and count tags, and the risky filter (AD-9: the server's risk)", () => {
  const list = [
    threeChanges({ proposalId: "a", createdAt: "2026-12-05T08:00:00.000Z", risk: { level: "risky", reasons: ["x"] } }),
    threeChanges({ proposalId: "b", createdAt: "2026-12-05T09:00:00.000Z" }),
    threeChanges({ proposalId: "c", createdAt: "2026-12-05T07:00:00.000Z", status: "accepted", risk: { level: "risky", reasons: ["y"] } }),
    threeChanges({ proposalId: "d", createdAt: "2026-12-05T06:00:00.000Z", risk: undefined }),
  ];

  it("tags a risky row Risky before the change count; a normal row only has the count", () => {
    expect(inboxRow(list[0]!, null, 0).tags).toEqual([
      { status: "danger", word: "Risky" },
      { status: "neutral", word: "3 changes" },
    ]);
    expect(inboxRow(list[1]!, null, 0).tags).toEqual([{ status: "neutral", word: "3 changes" }]);
    expect(isRisky(list[3]!)).toBe(false);
    expect(riskTag(list[3]!)).toBeNull();
  });

  it("filter=risky keeps only the items the server marks risky", () => {
    expect(inboxItems(list, "pending", "risky").map((p) => p.proposalId)).toEqual(["a"]);
    expect(inboxItems(list, "pending").map((p) => p.proposalId)).toEqual(["b", "a", "d"]);
    expect(inboxItems(list, "done", "risky").map((p) => p.proposalId)).toEqual(["c"]);
  });

  it("the filter is a search param: written, read back, and an unknown value dropped", () => {
    const base: StudioNavigationState = {
      activeOrgId: "org_1",
      orgs: [],
      activeProjectId: "acme",
      activeNav: "inbox",
      selection: null,
      activeWorkflowId: null,
      runHistoryDrawerOpen: false,
      activeProposalId: null,
      requestedProposalId: null,
      view: { ...DEFAULT_VIEW, inboxItem: "prop_1", inboxShow: "done", inboxFilter: "risky" },
    };
    expect(hrefForState(base)).toBe("/p/acme/inbox/prop_1?show=done&filter=risky");
    expect(viewFromSearch("inbox", { filter: "risky" }, DEFAULT_VIEW, "prop_1")).toMatchObject({ inboxFilter: "risky" });
    expect(viewFromSearch("inbox", {}, { ...DEFAULT_VIEW, inboxFilter: "risky" }).inboxFilter).toBe("all");
    expect(inboxSearchSchema.parse({ filter: "normal" }).filter).toBeUndefined();
    expect(inboxSearchSchema.parse({ filter: "risky" }).filter).toBe("risky");
  });
});

describe("accept selected through the proposals hook (AD-7)", () => {
  it("posts the chosen opIds and counts as an accept saving for useReviewSaving", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((done) => (release = done));
    const bodies: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      bodies.push(String(init?.body));
      await held;
      return json({ error: { code: "VALIDATION_FAILED", message: "m", issues: [{ code: "orphan_node", path: "workflows.w.nodes.n", message: "m" }] } }, 422);
    });
    const client = newClient();
    const { result } = renderHook(() => ({ accept: useAcceptSelectedProposal("acme", "prop_1"), saving: useReviewSaving("acme", "prop_1") }), {
      wrapper: withClient(client),
    });
    act(() => result.current.accept.mutate(["op-a"]));
    await waitFor(() => expect(result.current.saving).toBe("accept"));
    expect(JSON.parse(bodies[0]!)).toEqual({ opIds: ["op-a"] });
    await act(async () => {
      release();
      await held;
    });
    await waitFor(() => expect(result.current.accept.isError).toBe(true));
    const error = result.current.accept.error as AcceptRefusedError;
    expect(error).toBeInstanceOf(AcceptRefusedError);
    expect(error.code).toBe("VALIDATION_FAILED");
    expect(error.issues).toEqual([{ code: "orphan_node", path: "workflows.w.nodes.n", message: "m" }]);
  });

  it("story 8.3's one GET per decision: a success loads nothing itself (the inbox frame does), a refusal loads the list once", async () => {
    let refuse = false;
    let gets = 0;
    const partly = threeChanges({ proposalId: "prop_1", status: "partially_accepted", acceptedRev: 14, acceptedOpIds: ["op-a"] });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input).endsWith("/accept")) {
        return refuse
          ? json({ error: { code: "VALIDATION_FAILED", message: "m", issues: [{ code: "orphan_node", path: "workflows.w.nodes.n", message: "m" }] } }, 422)
          : json({ revision: 14, state: {}, semanticHash: "h", readiness: {}, proposal: partly });
      }
      gets += 1;
      return json({ proposals: [threeChanges({ proposalId: "prop_1" })] });
    });
    const client = newClient();
    const { result } = renderHook(() => ({ list: useProposals("acme"), accept: useAcceptSelectedProposal("acme", "prop_1") }), {
      wrapper: withClient(client),
    });
    await waitFor(() => expect(result.current.list.isSuccess).toBe(true));
    expect(gets).toBe(1);
    await act(async () => {
      await result.current.accept.mutateAsync(["op-a"]);
    });
    // the server's copy is in the cache at once, and no request was made for it
    expect(client.getQueryData<ProposalRecord[]>(proposalsKey("acme"))?.[0]?.status).toBe("partially_accepted");
    expect(client.getQueryState(proposalsKey("acme"))?.fetchStatus).toBe("idle");
    expect(gets).toBe(1);
    refuse = true;
    await act(async () => {
      await result.current.accept.mutateAsync(["op-a"]).catch(() => undefined);
    });
    await waitFor(() => expect(client.getQueryState(proposalsKey("acme"))?.fetchStatus).toBe("idle"));
    expect(gets).toBe(2);
  });
});

describe("the refusal copy (AD-10)", () => {
  it("names each blocking need in plain words; other refusals get the error copy; codes only in details", () => {
    const named = { workflows: [{ id: "wf", name: "Billing", nodes: [{ id: "n1", label: "Send receipt" }] }] };
    const partial = describeAcceptRefusal(
      new AcceptRefusedError(422, "VALIDATION_FAILED", "m", [{ code: "orphan_node", path: "workflows.wf.nodes.n1", message: "m" }]),
      {
        partial: true,
        named,
      },
    );
    expect(partial.sentence).toBe(
      "Accepting only the chosen changes would leave your app broken. Choose the changes they depend on too, or accept all of them.",
    );
    expect(partial.reasons).toEqual(['The step "Send receipt" isn\'t connected to the trigger.']);
    expect(partial.details).toBe("VALIDATION_FAILED\norphan_node at workflows.wf.nodes.n1");
    const other = describeAcceptRefusal(new AcceptRefusedError(409, "PROPOSAL_ALREADY_REVIEWED", "done"), { partial: false });
    expect(other.reasons).toEqual([]);
    expect(other.sentence).not.toContain("PROPOSAL_ALREADY_REVIEWED");
    expect(other.details).toBe("PROPOSAL_ALREADY_REVIEWED");
    // an issue with no copy of its own is not shown as a need
    const unknown = describeAcceptRefusal(new AcceptRefusedError(422, "VALIDATION_FAILED", "m", [{ code: "UNKNOWN_OP_ID", path: "opIds.x", message: "m" }]), {
      partial: true,
    });
    expect(unknown.reasons).toEqual([]);
    expect(unknown.sentence).toBe("The change would leave the project broken. Fix the issues it lists, then try again.");
  });
});

describe("back from the canvas preview to the item in Inbox", () => {
  it("returnToInbox ends the preview and opens the Inbox on that item", () => {
    setRole("builder");
    useStudioStore.setState({
      activeNav: "workflows",
      activeProposalId: "prop_3",
      selectedProposalOpIds: ["op-a"],
      view: { ...DEFAULT_VIEW, inboxFilter: "risky" },
    });
    useStudioStore.getState().returnToInbox();
    const s = useStudioStore.getState();
    expect(s.activeNav).toBe("inbox");
    expect(s.activeProposalId).toBeNull();
    expect(s.selectedProposalOpIds).toEqual([]);
    expect(s.canvasVisualDiff).toBeNull();
    expect(s.view.inboxItem).toBe("prop_3");
    expect(hrefForState(s)).toBe("/p/acme/inbox/prop_3?filter=risky");
  });
});

describe("review fixes: the revision from fresh data, the stale base, no changes, the chosen changes kept per tab", () => {
  beforeEach(() => setRole("builder"));

  it("a revision frame that lands while the item is open moves the label on, and says the app changed since the suggestion", () => {
    useStudioStore.setState({ projectState: createEmptyBlueprint("acme") });
    renderDetail(threeChanges());
    expect(screen.getByTestId("inbox-accept-all").textContent).toBe("Accept all 3 changes as revision 14");
    expect(screen.queryByTestId("inbox-detail-stale")).toBeNull();
    act(() => {
      useStudioStore.getState().applyIncomingRevision({ project: "acme", revision: 14, ops: [], author: { type: "human", id: "usr_2" } });
    });
    expect(screen.getByTestId("inbox-accept-all").textContent).toBe("Accept all 3 changes as revision 15");
    expect(screen.getByTestId("inbox-fact-after").textContent).toBe("Revision 15, not live until you deploy");
    const base = screen.getByTestId("inbox-fact-base");
    expect(base.textContent).toBe("Revision 13, now revision 14");
    expect(base.hasAttribute("data-stale")).toBe(true);
    const stale = screen.getByTestId("inbox-detail-stale");
    expect(stale.textContent).toContain("Your app changed since the agent suggested this (based on revision 13, now revision 14).");
    expect(stale.textContent).toContain("Check the changes before accepting.");
    expect(staleSuggestion(13, 14)).toEqual({
      title: "Your app changed since the agent suggested this (based on revision 13, now revision 14).",
      body: "Check the changes before accepting.",
    });
  });

  it("a suggestion with no changes says so and offers only Reject", () => {
    renderDetail(threeChanges({ ops: [] }));
    expect(screen.getByTestId("inbox-detail-no-changes").textContent).toBe(NO_CHANGES);
    expect(screen.queryByTestId("inbox-accept-all")).toBeNull();
    expect(screen.queryByTestId("inbox-accept-selected")).toBeNull();
    expect(screen.queryByText(/Accept 0/)).toBeNull();
    expect(screen.getByTestId("inbox-reject")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Review this suggested change" }).textContent).toContain(NO_CHANGES);
  });

  it("starts from the chosen changes kept for this tab (the canvas preview's choice) and keeps each new choice there", () => {
    writeChosenChanges("acme", "prop_3", ["op-a", "op-c"]);
    renderDetail(threeChanges());
    expect(rowCheckbox(/Pick Invoice Title/).getAttribute("aria-checked")).toBe("true");
    expect(rowCheckbox(/Pick Total/).getAttribute("aria-checked")).toBe("false");
    expect(screen.getByTestId("inbox-accept-selected").textContent).toBe("Accept 2 changes as revision 14");
    fireEvent.click(rowCheckbox(/Pick Invoice Title/));
    expect(readChosenChanges("acme", "prop_3", ["op-a", "op-b", "op-c"])).toEqual(["op-c"]);
    expect(window.sessionStorage.getItem("studio:proposalOps:acme:prop_3")).toBe(JSON.stringify(["op-c"]));
    // a kept choice that names no change of this suggestion is ignored
    writeChosenChanges("acme", "prop_3", ["op-gone"]);
    expect(readChosenChanges("acme", "prop_3", ["op-a", "op-b", "op-c"])).toBeNull();
  });

  it("back from the canvas: the heading takes focus once and the return is done", () => {
    useStudioStore.setState({ inboxReview: { proposalId: "prop_3", returning: true, inboxEntry: null } });
    renderDetail(threeChanges());
    expect(document.activeElement).toBe(screen.getByTestId("inbox-detail-title"));
    expect(useStudioStore.getState().inboxReview).toBeNull();
  });
});

describe("review fixes: Back to Inbox without a second Inbox entry", () => {
  beforeEach(() => setRole("builder"));
  /** The router's history, faked at entry `here` (AD-1: the store goes through the router, never window.history). */
  function fakeHistory(here: number | null) {
    const back = vi.fn();
    const unregister = registerStudioHistory({ index: () => here, back });
    return { back, unregister };
  }

  /** Runs returnToInbox with the history at entry `here`; returns the router navigations and the Back calls. */
  function returnAt(here: number | null, inboxEntry: number | null) {
    const history = fakeHistory(here);
    const calls: Array<[string, unknown]> = [];
    const unregister = registerStudioNavigator((href, options) => calls.push([href, options]));
    try {
      useStudioStore.setState({ activeNav: "workflows", activeProposalId: "prop_3", inboxReview: { proposalId: "prop_3", returning: false, inboxEntry } });
      useStudioStore.getState().returnToInbox();
    } finally {
      unregister();
      history.unregister();
    }
    return { calls, backs: history.back.mock.calls.length };
  }

  it("Show on canvas records the Inbox item's history entry", () => {
    const history = fakeHistory(4);
    useStudioStore.getState().openReviewFromInbox("prop_3");
    history.unregister();
    expect(useStudioStore.getState().inboxReview).toEqual({ proposalId: "prop_3", returning: false, inboxEntry: 4 });
  });

  it("returnToInbox goes back when the canvas entry is right on the Inbox item's, marks the return and says Back in Inbox", () => {
    const { calls, backs } = returnAt(5, 4);
    expect(backs).toBe(1);
    expect(calls).toEqual([]);
    const s = useStudioStore.getState();
    expect(s.inboxReview).toEqual({ proposalId: "prop_3", returning: true, inboxEntry: null });
    expect(s.liveAnnouncement).toBe("Back in Inbox");
    expect(s.activeProposalId).toBeNull();
    expect(s.view.inboxItem).toBe("prop_3");
  });

  it("otherwise (more entries pushed since, or no recorded entry) it replaces the canvas entry", () => {
    for (const [here, entry] of [
      [7, 4],
      [5, null],
      [null, 4],
    ] as const) {
      const { calls, backs } = returnAt(here, entry);
      expect(backs).toBe(0);
      expect(calls).toEqual([["/p/acme/inbox/prop_3", { replace: true }]]);
      expect(useStudioStore.getState().liveAnnouncement).toBe("Back in Inbox");
      vi.restoreAllMocks();
    }
  });

  it("story 8.5: the preview strip offers Back to Inbox and Exit preview, and nothing to accept or reject", () => {
    const onBack = vi.fn();
    const onExit = vi.fn();
    render(<ProposalPreviewStrip onBack={onBack} onExit={onExit} />);
    const strip = screen.getByTestId("proposal-preview-strip");
    expect(strip.textContent).toContain("Previewing a suggested change");
    fireEvent.click(screen.getByTestId("proposal-back-to-inbox"));
    fireEvent.click(screen.getByTestId("proposal-exit-preview"));
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(Array.from(strip.querySelectorAll("button")).map((b) => b.textContent)).toEqual(["Back to Inbox", "Exit preview"]);
  });

  it("Show on canvas from the Inbox page marks the preview as opened from Inbox", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => json({ proposals: [threeChanges()] }));
    render(<InboxPage project="acme" itemId="prop_3" show="pending" filter="all" />, { wrapper: withClient(newClient()) });
    fireEvent.click(await screen.findByTestId("inbox-show-on-canvas"));
    expect(useStudioStore.getState().inboxReview).toMatchObject({ proposalId: "prop_3", returning: false });
    expect(navigateSpy).toHaveBeenCalledWith(expect.objectContaining({ to: "/p/$project/workflows/$workflowId", search: { proposal: "prop_3" } }));
  });

  it("the risky filter's empty state uses the copy and does not restate the server's risk rules", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => json({ proposals: [threeChanges()] }));
    render(<InboxPage project="acme" itemId={null} show="pending" filter="risky" />, { wrapper: withClient(newClient()) });
    expect(await screen.findByText(RISKY_EMPTY.title)).toBeTruthy();
    expect(screen.getByText(RISKY_EMPTY.body)).toBeTruthy();
    expect(RISKY_EMPTY).toEqual({
      title: "No risky suggested changes.",
      body: "Studio marks a change risky when it needs extra care.",
      action: "Show everything",
    });
  });
});
