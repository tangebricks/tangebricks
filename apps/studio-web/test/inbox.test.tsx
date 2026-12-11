import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeChange } from "../src/copy/changes.ts";
import { invalidateProposals, proposalsKey, useAcceptProposal, useProposals } from "../src/data/proposals.ts";
import { DEFAULT_VIEW, hrefForState, inboxSearchSchema, viewFromSearch } from "../src/navigation.ts";
import type { StudioNavigationState } from "../src/navigation.ts";
import { InboxDetail, outcomeSentence } from "../src/pages/inbox/detail.tsx";
import { relativeAge } from "../src/copy/time.ts";
import { inboxItems, inboxRow, proposalTitle, proposerName } from "../src/pages/inbox/items.ts";
import { useStudioStore } from "../src/store.ts";
import type { ProposalRecord, StudioOrgRole } from "../src/types.ts";
import { useLiveProjectSync } from "../src/useLiveProjectSync.ts";

// Story 8.1: the Inbox tracer's units. The proposals hook (its key, the list, Accept all and a refusal), the WebSocket
// frame that invalidates it, the role gating of Accept and Reject, the page logic (order, filter, row text, ages), the
// plain change list, and the Inbox's URL (the selected item in the path, `show=done` in the search).

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function proposal(over: Partial<ProposalRecord> & { proposalId: string }): ProposalRecord {
  return {
    project: "acme",
    baseRev: 1,
    actor: { type: "agent", id: "agent:claude-code", client: "Claude Desktop" },
    ops: [{ opId: `${over.proposalId}-op`, type: "enable_brick", brickId: "email", config: {} }],
    summary: "Turn on email",
    status: "pending",
    diff: {} as ProposalRecord["diff"],
    proposedState: {} as ProposalRecord["proposedState"],
    proposedReadiness: {} as ProposalRecord["proposedReadiness"],
    createdAt: "2026-12-04T10:00:00.000Z",
    ...over,
  } as ProposalRecord;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function withClient(client: QueryClient) {
  return ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

describe("the proposals hook (AD-7)", () => {
  it("keys the list ['p', project, 'proposals'] and loads it from the existing endpoint", async () => {
    expect(proposalsKey("acme")).toEqual(["p", "acme", "proposals"]);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => json({ proposals: [proposal({ proposalId: "prop_1" })] }));
    const client = newClient();
    const { result } = renderHook(() => useProposals("acme"), { wrapper: withClient(client) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.map((p) => p.proposalId)).toEqual(["prop_1"]);
    expect(String(fetchMock.mock.calls[0]![0])).toBe("/api/projects/acme/proposals");
    expect(client.getQueryData(proposalsKey("acme"))).toHaveLength(1);
  });

  it("fails with the wire code, so the page shows the copy module's sentence and Retry", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => json({ error: { code: "FORBIDDEN_PROJECT", message: "no" } }, 403));
    const { result } = renderHook(() => useProposals("acme"), { wrapper: withClient(newClient()) });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect((result.current.error as { code?: string }).code).toBe("FORBIDDEN_PROJECT");
  });

  it("is invalidated by name: the list loads again", async () => {
    let calls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      calls += 1;
      return json({ proposals: Array.from({ length: calls }, (_, i) => proposal({ proposalId: `prop_${i}` })) });
    });
    const client = newClient();
    const { result } = renderHook(() => useProposals("acme"), { wrapper: withClient(client) });
    await waitFor(() => expect(result.current.data).toHaveLength(1));
    act(() => invalidateProposals(client, "acme"));
    await waitFor(() => expect(result.current.data).toHaveLength(2));
    // no client (unit renders) or no project: nothing happens
    expect(() => invalidateProposals(null, "acme")).not.toThrow();
  });

  it("Accept all posts no op selection, and moves the item in the cache to the server's copy", async () => {
    const accepted = proposal({ proposalId: "prop_1", status: "accepted", acceptedRev: 7 });
    const bodies: string[] = [];
    let listed: ProposalRecord = proposal({ proposalId: "prop_1" });
    let resolveRefetch: () => void = () => undefined;
    const refetchHeld = new Promise<void>((done) => (resolveRefetch = done));
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input).endsWith("/accept")) {
        bodies.push(String(init?.body));
        listed = accepted;
        return json({ revision: 7, state: {}, semanticHash: "h", readiness: {}, proposal: accepted });
      }
      // the list the server gives after the accept is held, so the cache shows the accept's own copy first
      if (listed === accepted) await refetchHeld;
      return json({ proposals: [listed] });
    });
    const client = newClient();
    const { result } = renderHook(() => ({ list: useProposals("acme"), accept: useAcceptProposal("acme", "prop_1") }), { wrapper: withClient(client) });
    await waitFor(() => expect(result.current.list.isSuccess).toBe(true));
    await act(async () => {
      await result.current.accept.mutateAsync();
    });
    expect(bodies).toEqual(["{}"]);
    expect(client.getQueryData<ProposalRecord[]>(proposalsKey("acme"))?.[0]?.status).toBe("accepted");
    // story 8.3: the accept itself does not load the list again; the inbox frame it causes does (one request per write)
    expect(client.getQueryState(proposalsKey("acme"))?.fetchStatus).toBe("idle");
    resolveRefetch();
    act(() => invalidateProposals(client, "acme"));
    await waitFor(() => expect(client.getQueryState(proposalsKey("acme"))?.fetchStatus).toBe("idle"));
    expect(client.getQueryData<ProposalRecord[]>(proposalsKey("acme"))?.[0]?.status).toBe("accepted");
  });

  it("an accept the server refuses keeps its code", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => json({ error: { code: "PROPOSAL_ALREADY_REVIEWED", message: "done" } }, 409));
    const { result } = renderHook(() => useAcceptProposal("acme", "prop_1"), { wrapper: withClient(newClient()) });
    await act(async () => {
      await result.current.mutateAsync().catch(() => undefined);
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect((result.current.error as { code?: string; status?: number }).code).toBe("PROPOSAL_ALREADY_REVIEWED");
  });
});

describe("the project WebSocket's proposal frames invalidate the list (no polling)", () => {
  beforeEach(() => {
    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "alice@example.com", name: "Alice" },
      orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
      activeOrgId: "org_1",
      activeProjectId: "acme",
    });
  });

  function mountLive() {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 404 }));
    const sockets: FakeSocket[] = [];
    class FakeSocket {
      url: string;
      listeners: Record<string, Array<(event?: unknown) => void>> = {};
      close = vi.fn();
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }
      addEventListener(type: string, listener: (event?: unknown) => void) {
        (this.listeners[type] ??= []).push(listener);
      }
      emit(frame: unknown) {
        for (const listener of this.listeners.message ?? []) listener({ data: JSON.stringify(frame) });
      }
    }
    vi.stubGlobal("WebSocket", FakeSocket);
    const client = newClient();
    client.setQueryData(proposalsKey("acme"), []);
    function Live() {
      useLiveProjectSync(true, { proposals: false });
      return null;
    }
    render(
      <QueryClientProvider client={client}>
        <Live />
      </QueryClientProvider>,
    );
    expect(sockets).toHaveLength(1);
    expect(client.getQueryState(proposalsKey("acme"))?.isInvalidated).toBe(false);
    return { client, socket: sockets[0]! };
  }

  it("an `inbox` frame of kind proposal marks ['p', project, 'proposals'] stale; the legacy `proposal` frame does not (story 8.3)", () => {
    const { client, socket } = mountLive();
    act(() => socket.emit({ type: "proposal", action: "created", project: "acme", proposal: proposal({ proposalId: "prop_9" }) }));
    expect(client.getQueryState(proposalsKey("acme"))?.isInvalidated).toBe(false);
    act(() => socket.emit({ type: "inbox", project: "acme", kind: "proposal", id: "prop_9", event: "created", at: "2026-12-05T00:00:00.000Z" }));
    expect(client.getQueryState(proposalsKey("acme"))?.isInvalidated).toBe(true);
  });

  it("a `connected` frame marks it stale too, since frames may have been missed (the first one joins a load in flight; story 8.3)", () => {
    const { client, socket } = mountLive();
    act(() => socket.emit({ type: "connected", project: "acme", currentRevision: 0 }));
    expect(client.getQueryState(proposalsKey("acme"))?.isInvalidated).toBe(true);
  });

  it("the proposals query never polls: it has no refetchInterval", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => json({ proposals: [] }));
    const client = newClient();
    const { result } = renderHook(() => useProposals("acme"), { wrapper: withClient(client) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const query = client.getQueryCache().find({ queryKey: proposalsKey("acme") })!;
    expect(query.observers.length).toBeGreaterThan(0);
    for (const observer of query.observers) expect(observer.options.refetchInterval).toBeFalsy();
    expect(client.getDefaultOptions().queries?.refetchInterval).toBeFalsy();
  });
});

describe("Accept all and Reject are gated by can() (AD-13)", () => {
  function renderDetail(role: StudioOrgRole) {
    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "v@example.com", name: "V" },
      orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
      activeOrgId: "org_1",
      activeProjectId: "acme",
    });
    const p = proposal({
      proposalId: "prop_1",
      ops: [
        { opId: "a", type: "enable_brick", brickId: "email", config: {} },
        { opId: "b", type: "remove_entity", name: "notes" },
      ],
    });
    const client = newClient();
    const view = render(<InboxDetail key="prop_1" project="acme" proposal={p} userId="usr_1" now={Date.parse("2026-12-04T10:05:00.000Z")} />, {
      wrapper: withClient(client),
    });
    return { client, p, view };
  }

  it("a viewer sees both disabled, with the role helper's reason", () => {
    renderDetail("viewer");
    const accept = screen.getByTestId("inbox-accept-all");
    expect(accept.textContent).toContain("Accept all 2 changes");
    expect(accept.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByTestId("inbox-reject").getAttribute("aria-disabled")).toBe("true");
    expect(screen.getAllByText("Viewers can't accept or reject suggested changes. Ask an owner, admin or builder.").length).toBeGreaterThan(0);
  });

  it("a builder can accept and reject; the detail shows the agent, age, title and the plain change list", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => json({ error: { code: "VALIDATION_FAILED", message: "bad_ref" } }, 422));
    renderDetail("builder");
    expect(screen.getByTestId("inbox-detail-agent").textContent).toBe("Claude Desktop");
    expect(screen.getByText("5 min ago")).toBeDefined();
    expect(screen.getByTestId("inbox-detail-title").textContent).toBe("Turn on email");
    // story 8.4: the changes are diff rows grouped by the object they touch, the marker read as a word
    const groups = Array.from(screen.getByTestId("inbox-detail-changes").querySelectorAll("[data-slot=diff-group]"));
    expect(groups.map((g) => g.getAttribute("aria-label"))).toEqual(["Brick Email", "Data table notes"]);
    expect(Array.from(screen.getByTestId("inbox-detail-changes").querySelectorAll("li")).map((li) => li.textContent)).toEqual([
      "+AddedBrickTurn on",
      "−RemovedData tableRemove",
    ]);
    const accept = screen.getByTestId("inbox-accept-all");
    expect(accept.getAttribute("aria-disabled")).not.toBe("true");
    fireEvent.click(accept);
    // the refusal: the copy module's sentence, never the raw code
    const error = await screen.findByTestId("inbox-detail-error");
    expect(error.textContent).toContain("The change would leave the project broken. Fix the issues it lists, then try again.");
    // story 8.4: the code is only in the collapsed Details, never in the sentence
    const details = error.querySelector<HTMLDetailsElement>("[data-slot=callout-details]")!;
    expect(details.open).toBe(false);
    expect(details.querySelector("code")!.textContent).toBe("VALIDATION_FAILED");
    // everything shown outside the collapsed Details (the title and the body) is plain words, with no code
    const visible = error.cloneNode(true) as HTMLElement;
    visible.querySelector("details")!.remove();
    expect(visible.textContent).toContain("The change would leave the project broken. Fix the issues it lists, then try again.");
    expect(visible.textContent).not.toContain("VALIDATION_FAILED");
    expect(visible.textContent).not.toContain("bad_ref");
    expect(String(fetchMock.mock.calls[0]![0])).toBe("/api/projects/acme/proposals/prop_1/accept");
  });

  it("a choice still saving keeps both actions disabled after switching to another item and back (no double accept)", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((done) => (release = done));
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      await held;
      return json({ error: { code: "VALIDATION_FAILED", message: "x" } }, 422);
    });
    const { p, view } = renderDetail("builder");
    fireEvent.click(screen.getByTestId("inbox-accept-all"));
    await waitFor(() => expect(screen.getByTestId("inbox-accept-all").getAttribute("aria-busy")).toBe("true"));
    // switch away (another item) and back: the detail remounts
    const other = proposal({ proposalId: "prop_2" });
    view.rerender(<InboxDetail key="prop_2" project="acme" proposal={other} userId="usr_1" now={0} />);
    expect(screen.getByTestId("inbox-accept-all").getAttribute("aria-disabled")).not.toBe("true");
    view.rerender(<InboxDetail key="prop_1" project="acme" proposal={p} userId="usr_1" now={0} />);
    const accept = screen.getByTestId("inbox-accept-all");
    expect(accept.getAttribute("aria-busy")).toBe("true");
    expect(accept.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByTestId("inbox-reject").getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(accept);
    fireEvent.click(screen.getByTestId("inbox-reject"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      release();
      await held;
    });
    await waitFor(() => expect(screen.getByTestId("inbox-accept-all").getAttribute("aria-busy")).toBeNull());
  });

  it("once accepted, focus moves to the item's heading and a polite live region says what happened", () => {
    const { p, view } = renderDetail("builder");
    screen.getByTestId("inbox-accept-all").focus();
    expect(screen.getByTestId("inbox-detail-announcement").textContent).toBe("");
    view.rerender(<InboxDetail key="prop_1" project="acme" proposal={{ ...p, status: "accepted", acceptedRev: 7 }} userId="usr_1" now={0} />);
    expect(screen.queryByTestId("inbox-accept-all")).toBeNull();
    const heading = screen.getByTestId("inbox-detail-title");
    expect(document.activeElement).toBe(heading);
    expect(heading.getAttribute("tabindex")).toBe("-1");
    const status = screen.getByTestId("inbox-detail-announcement");
    expect(status.getAttribute("role")).toBe("status");
    expect(status.textContent).toBe("Accepted. Revision 7 created.");
  });

  it("says Rejected. for a rejected item, and nothing for one that was already done when opened", () => {
    expect(outcomeSentence(proposal({ proposalId: "r", status: "rejected" }))).toBe("Rejected.");
    expect(outcomeSentence(proposal({ proposalId: "a", status: "accepted", acceptedRev: 3 }))).toBe("Accepted. Revision 3 created.");
    expect(outcomeSentence(proposal({ proposalId: "p" }))).toBe("");
    renderDetail("builder").view.rerender(
      <InboxDetail key="r" project="acme" proposal={proposal({ proposalId: "r", status: "rejected" })} userId="usr_1" now={0} />,
    );
    expect(screen.getByTestId("inbox-detail-announcement").textContent).toBe("");
  });
});

describe("the Inbox's page logic", () => {
  const list = [
    proposal({ proposalId: "old", createdAt: "2026-12-04T08:00:00.000Z" }),
    proposal({ proposalId: "new", createdAt: "2026-12-04T09:00:00.000Z" }),
    proposal({ proposalId: "acc", createdAt: "2026-12-04T07:00:00.000Z", status: "accepted" }),
    proposal({ proposalId: "rej", createdAt: "2026-12-04T09:30:00.000Z", status: "rejected" }),
  ];

  it("lists pending items newest first, and done items (accepted, rejected) under show=done", () => {
    expect(inboxItems(list, "pending").map((p) => p.proposalId)).toEqual(["new", "old"]);
    expect(inboxItems(list, "done").map((p) => p.proposalId)).toEqual(["rej", "acc"]);
  });

  it("writes each row: title, agent, a change count tag, age; done rows lead with what happened", () => {
    const now = Date.parse("2026-12-04T10:00:00.000Z");
    expect(inboxRow(list[1]!, null, now)).toEqual({
      id: "new",
      title: "Turn on email",
      secondary: "Claude Desktop",
      meta: "1 h ago",
      tags: [{ status: "neutral", word: "1 change" }],
    });
    expect(inboxRow(list[3]!, null, now).status).toEqual({ status: "neutral", word: "Rejected" });
    expect(inboxRow(list[2]!, null, now).status).toEqual({ status: "ok", word: "Accepted" });
  });

  it("titles, names and ages in plain words", () => {
    expect(proposalTitle(proposal({ proposalId: "x", summary: "First line\nMore detail" }))).toBe("First line");
    expect(proposalTitle(proposal({ proposalId: "x", summary: "" }))).toBe("Suggested change");
    expect(proposerName(proposal({ proposalId: "x", actor: { type: "agent", id: "agent:cursor" } }), null)).toBe("cursor");
    expect(proposerName(proposal({ proposalId: "x", actor: { type: "human", id: "usr_1" } }), "usr_1")).toBe("You");
    expect(proposerName(proposal({ proposalId: "x", actor: { type: "human", id: "usr_2" } }), "usr_1")).toBe("usr_2");
    const now = Date.parse("2026-12-04T10:00:00.000Z");
    expect(relativeAge("2026-12-04T09:59:30.000Z", now)).toBe("just now");
    expect(relativeAge("2026-12-04T09:55:00.000Z", now)).toBe("5 min ago");
    expect(relativeAge("2026-12-04T07:00:00.000Z", now)).toBe("3 h ago");
    expect(relativeAge("2026-12-02T10:00:00.000Z", now)).toBe("2 d ago");
    expect(relativeAge("not a date", now)).toBe("");
  });

  it("describes each change verb first", () => {
    expect(describeChange({ opId: "1", type: "add_entity", entity: { name: "invoices", fields: [] } } as never)).toBe("Add the invoices data table");
    expect(describeChange({ opId: "2", type: "update_node", workflowId: "wf", nodeId: "n1" } as never)).toBe("Change a step in a workflow");
    expect(describeChange({ opId: "3", type: "connect_edges", workflowId: "wf", edges: [{}, {}] } as never)).toBe("Add 2 wires between steps in a workflow");
    expect(describeChange({ opId: "4", type: "set_integration", app: "stripe", integration: null } as never)).toBe("Remove the imported stripe API");
  });
});

describe("the Inbox's URL (AD-2)", () => {
  const base: StudioNavigationState = {
    activeOrgId: "org_1",
    orgs: [],
    activeProjectId: "acme saas",
    activeNav: "inbox",
    selection: null,
    activeWorkflowId: null,
    runHistoryDrawerOpen: false,
    activeProposalId: null,
    requestedProposalId: null,
    view: DEFAULT_VIEW,
  };

  it("keeps the selected item in the path and show=done in the search", () => {
    expect(hrefForState(base)).toBe("/p/acme%20saas/inbox");
    expect(hrefForState({ ...base, view: { ...DEFAULT_VIEW, inboxItem: "prop_1", inboxShow: "done", environment: "production" } })).toBe(
      "/p/acme%20saas/inbox/prop_1?show=done&env=production",
    );
  });

  it("reads the route into the view, and drops an unknown filter", () => {
    expect(viewFromSearch("inbox", { show: "done" }, DEFAULT_VIEW, "prop_1")).toMatchObject({ inboxItem: "prop_1", inboxShow: "done" });
    expect(viewFromSearch("inbox", {}, { ...DEFAULT_VIEW, inboxItem: "prop_1" })).toMatchObject({ inboxItem: "", inboxShow: "pending" });
    // another page keeps the Inbox's view as it was
    expect(viewFromSearch("data", {}, { ...DEFAULT_VIEW, inboxItem: "prop_1" }).inboxItem).toBe("prop_1");
    expect(inboxSearchSchema.parse({ show: "all", other: "x" })).toEqual({ show: undefined, proposal: undefined, newProject: undefined, env: undefined });
  });
});
