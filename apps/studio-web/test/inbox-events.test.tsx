import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalRequestRecord } from "../src/api.ts";
import { approvalsKey, approvalsListKey, invalidateApprovals, useApprovals } from "../src/data/approvals.ts";
import { proposalsKey } from "../src/data/proposals.ts";
import { ApprovalDetail } from "../src/pages/inbox/approval-detail.tsx";
import { useStudioStore } from "../src/store.ts";
import { applyInboxFrame, useLiveProjectSync } from "../src/useLiveProjectSync.ts";
import type { InboxFrame } from "../src/useLiveProjectSync.ts";

// Story 8.3 (AD-7, AD-8): `inbox` frames on the project socket invalidate the matching react-query keys; the approvals
// list is a react-query hook refreshed by those frames and on reconnect, and nothing polls it any more. Story 8.5: the
// approvals bar is gone; the Inbox reads every request of the project (`status` all) and decides one in its detail.

/** The Inbox's approval requests: the listing the Inbox reads, each request's detail (with Approve and Reject). */
function InboxApprovals() {
  const project = useStudioStore((s) => s.activeProjectId);
  const approvals = useApprovals(project, "all").data ?? [];
  return (
    <>
      {approvals.map((a: ApprovalRequestRecord) => (
        <div key={a.approvalId} data-testid={`approval-${a.approvalId}`}>
          <ApprovalDetail project={project ?? ""} approval={a} now={Date.now()} />
        </div>
      ))}
    </>
  );
}

/** The request's status as its detail shows it. */
const shownStatus = (id: string) => screen.getByTestId(`approval-${id}`).querySelector("[data-testid=approval-detail]")?.getAttribute("data-status");

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

function approval(id: string, status = "pending") {
  return {
    approvalId: id,
    projectId: "acme",
    action: "deploy",
    env: "preview",
    target: null,
    blueprintRev: 3,
    planFingerprint: null,
    status,
    requestedBy: { tokenId: "tok_1", clientName: "claude-code", userId: null },
    decidedBy: null,
    summary: {},
    createdAt: new Date().toISOString(),
    decidedAt: null,
    consumedAt: null,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  };
}

const frame = (over: Partial<InboxFrame>): InboxFrame => ({
  type: "inbox",
  project: "acme",
  kind: "approval",
  id: "apr_1",
  event: "created",
  at: "2026-12-05T00:00:00.000Z",
  ...over,
});

beforeEach(() => {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "alice@example.com", name: "Alice" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
    activeOrgId: "org_1",
    activeProjectId: "acme",
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("applyInboxFrame: a frame marks exactly its kind's keys stale", () => {
  function seeded() {
    const client = newClient();
    client.setQueryData(proposalsKey("acme"), []);
    client.setQueryData(approvalsListKey("acme", "pending"), []);
    client.setQueryData(approvalsListKey("acme", "all"), []);
    client.setQueryData(approvalsListKey("beta", "pending"), []);
    return client;
  }
  const stale = (client: QueryClient, key: readonly unknown[]) => client.getQueryState(key)?.isInvalidated;

  it("kind approval: every approvals listing of the project, not proposals, not another project", () => {
    const client = seeded();
    applyInboxFrame(client, "acme", frame({ kind: "approval", event: "expired" }));
    expect(stale(client, approvalsListKey("acme", "pending"))).toBe(true);
    expect(stale(client, approvalsListKey("acme", "all"))).toBe(true);
    expect(stale(client, proposalsKey("acme"))).toBe(false);
    expect(stale(client, approvalsListKey("beta", "pending"))).toBe(false);
  });

  it("kind proposal: the proposals only", () => {
    const client = seeded();
    applyInboxFrame(client, "acme", frame({ kind: "proposal", id: "prop_1", event: "decided" }));
    expect(stale(client, proposalsKey("acme"))).toBe(true);
    expect(stale(client, approvalsListKey("acme", "pending"))).toBe(false);
  });

  it("a frame for another project changes nothing; no client is fine", () => {
    const client = seeded();
    applyInboxFrame(client, "acme", frame({ project: "beta" }));
    expect(stale(client, approvalsListKey("acme", "pending"))).toBe(false);
    expect(() => applyInboxFrame(null, "acme", frame({}))).not.toThrow();
    expect(() => invalidateApprovals(undefined, "acme")).not.toThrow();
    expect(approvalsListKey("acme", "pending").slice(0, 3)).toEqual([...approvalsKey("acme")]);
    expect(approvalsKey("acme")).toEqual(["p", "acme", "approvals"]);
  });
});

describe("the project socket's inbox frames reach the approvals and proposals keys", () => {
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
      emit(data: unknown) {
        for (const listener of this.listeners.message ?? []) listener({ data: JSON.stringify(data) });
      }
    }
    vi.stubGlobal("WebSocket", FakeSocket);
    const client = newClient();
    client.setQueryData(proposalsKey("acme"), []);
    client.setQueryData(approvalsListKey("acme", "pending"), []);
    function Live() {
      useLiveProjectSync(true, { proposals: false });
      return null;
    }
    render(
      <QueryClientProvider client={client}>
        <Live />
      </QueryClientProvider>,
    );
    return { client, socket: sockets[0]! };
  }

  it("an approval frame marks the approvals stale; a proposal frame the proposals", () => {
    const { client, socket } = mountLive();
    act(() => socket.emit(frame({ kind: "approval", event: "decided" })));
    expect(client.getQueryState(approvalsListKey("acme", "pending"))?.isInvalidated).toBe(true);
    expect(client.getQueryState(proposalsKey("acme"))?.isInvalidated).toBe(false);
    act(() => socket.emit(frame({ kind: "proposal", id: "prop_1", event: "created" })));
    expect(client.getQueryState(proposalsKey("acme"))?.isInvalidated).toBe(true);
  });

  it("the first `connected` of a session (a catch-up) marks the approvals stale too", () => {
    const { client, socket } = mountLive();
    act(() => socket.emit({ type: "connected", project: "acme", currentRevision: 0 }));
    expect(client.getQueryState(approvalsListKey("acme", "pending"))?.isInvalidated).toBe(true);
  });
});

describe("review fix 1: approvals requests, counted (first load and first connect, reconnect, decision)", () => {
  /**
   * Studio with the live socket and the Inbox's approval requests; counts the approvals GETs it makes. `holdFirstLoad` keeps the
   * first GET open until `releaseFirstLoad`; `server.pending` is what the server lists when each GET starts.
   */
  function mountStudio(
    decide: (url: string) => Response = () => json({ project: "acme", approval: approval("apr_1", "approved") }),
    options: { holdFirstLoad?: boolean; initial?: Array<ReturnType<typeof approval>> } = {},
  ) {
    const server = { pending: options.initial ?? [approval("apr_1")] };
    let releaseFirstLoad: () => void = () => undefined;
    const firstLoadHeld = options.holdFirstLoad ? new Promise<void>((resolve) => (releaseFirstLoad = resolve)) : null;
    let loads = 0;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (init?.method === "POST" && url.includes("/approvals/")) {
        const res = decide(url);
        if (res.ok) server.pending = server.pending.map((a) => ({ ...a, status: url.endsWith("/approve") ? "approved" : "rejected" }));
        return res;
      }
      if (url.includes("/approvals")) {
        loads += 1;
        const listed = server.pending;
        if (loads === 1 && firstLoadHeld) await firstLoadHeld;
        return json({ approvals: listed });
      }
      return new Response("{}", { status: 404 });
    });
    const sockets: FakeSocket[] = [];
    class FakeSocket {
      listeners: Record<string, Array<(event?: unknown) => void>> = {};
      close = vi.fn();
      constructor() {
        sockets.push(this);
      }
      addEventListener(type: string, listener: (event?: unknown) => void) {
        (this.listeners[type] ??= []).push(listener);
      }
      emit(data: unknown) {
        for (const listener of this.listeners.message ?? []) listener({ data: JSON.stringify(data) });
      }
    }
    vi.stubGlobal("WebSocket", FakeSocket);
    const client = newClient();
    function Live() {
      useLiveProjectSync(true, { proposals: false });
      return <InboxApprovals />;
    }
    render(
      <QueryClientProvider client={client}>
        <Live />
      </QueryClientProvider>,
    );
    const gets = () => fetchMock.mock.calls.filter(([url, init]) => String(url).includes("/approvals") && (init?.method ?? "GET") === "GET").length;
    return { client, socket: sockets[0]!, gets, server, releaseFirstLoad: () => releaseFirstLoad() };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

  it("the socket connects while the first load is in flight: one GET in all (the catch-up joins it)", async () => {
    const { socket, gets, releaseFirstLoad } = mountStudio(undefined, { holdFirstLoad: true });
    await waitFor(() => expect(gets()).toBe(1));
    act(() => socket.emit({ type: "connected", project: "acme", currentRevision: 0 }));
    releaseFirstLoad();
    await screen.findByTestId("approval-apr_1");
    await settle();
    expect(gets()).toBe(1);
  });

  it("the socket connects after the first load finished: one catch-up GET (two in all)", async () => {
    const { socket, gets } = mountStudio();
    await screen.findByTestId("approval-apr_1");
    act(() => socket.emit({ type: "connected", project: "acme", currentRevision: 0 }));
    await waitFor(() => expect(gets()).toBe(2));
    await settle();
    expect(gets()).toBe(2);
  });

  it("an approval asked for between the first load and the socket opening shows up", async () => {
    const { socket, gets, server } = mountStudio(undefined, { initial: [] });
    await waitFor(() => expect(gets()).toBe(1));
    await settle();
    expect(screen.queryByTestId("approval-apr_late")).toBeNull();
    // the agent asks now: its inbox frame went out before this socket was open
    server.pending = [approval("apr_late")];
    act(() => socket.emit({ type: "connected", project: "acme", currentRevision: 0 }));
    await screen.findByTestId("approval-apr_late");
  });

  it("reconnect: exactly one more GET", async () => {
    const { socket, gets } = mountStudio();
    await screen.findByTestId("approval-apr_1");
    act(() => socket.emit({ type: "connected", project: "acme", currentRevision: 0 }));
    await waitFor(() => expect(gets()).toBe(2));
    await settle();
    act(() => socket.emit({ type: "connected", project: "acme", currentRevision: 0 }));
    await waitFor(() => expect(gets()).toBe(3));
    await settle();
    expect(gets()).toBe(3);
  });

  it("a decision: the answer moves the request at once, and its inbox frame causes the only GET", async () => {
    const { socket, gets } = mountStudio();
    fireEvent.click(await screen.findByTestId("approval-approve"));
    await waitFor(() => expect(shownStatus("apr_1")).toBe("approved"));
    await settle();
    expect(gets()).toBe(1);
    act(() => socket.emit(frame({ event: "decided" })));
    await waitFor(() => expect(gets()).toBe(2));
    await settle();
    expect(gets()).toBe(2);
  });

  it("a refused decision (no frame comes) refetches once by itself", async () => {
    const { gets } = mountStudio(() => json({ error: { code: "APPROVAL_EXPIRED", message: "Approval apr_1 expired." } }, 403));
    fireEvent.click(await screen.findByTestId("approval-reject"));
    await waitFor(() => expect(gets()).toBe(2));
    await settle();
    expect(gets()).toBe(2);
  });
});

describe("the Inbox's approval requests read the approvals hook and never poll", () => {
  function renderInbox(client: QueryClient) {
    return render(
      <QueryClientProvider client={client}>
        <InboxApprovals />
      </QueryClientProvider>,
    );
  }

  it("loads once, sends no request while time passes, and loads again on an inbox frame's invalidation", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => json({ approvals: [approval("apr_1")] }));
    const client = newClient();
    renderInbox(client);
    await screen.findByTestId("approval-apr_1");
    // (spied once the first load is shown: the testing library's own waiting uses intervals)
    const setIntervalSpy = vi.spyOn(window, "setInterval");
    const approvalCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).includes("/approvals")).length;
    expect(approvalCalls()).toBe(1);
    expect(String(fetchMock.mock.calls[0]![0])).toBe("/api/projects/acme/approvals");
    // the old bar asked every 2 s: no interval now, and no further request
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(setIntervalSpy).not.toHaveBeenCalled();
    expect(approvalCalls()).toBe(1);
    const query = client.getQueryCache().find({ queryKey: approvalsListKey("acme", "all") })!;
    for (const observer of query.observers) expect(observer.options.refetchInterval).toBeFalsy();

    // a frame says it was decided elsewhere: one reload, and the request reads Approved
    fetchMock.mockImplementation(async () => json({ approvals: [approval("apr_1", "approved")] }));
    act(() => applyInboxFrame(client, "acme", frame({ event: "decided" })));
    await waitFor(() => expect(shownStatus("apr_1")).toBe("approved"));
    expect(approvalCalls()).toBe(2);
  });

  it("approve posts the decision, says so, and moves the request at once", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (init?.method === "POST" && url.endsWith("/approvals/apr_1/approve")) return json({ project: "acme", approval: approval("apr_1", "approved") });
      return json({ approvals: [approval("apr_1")] });
    });
    renderInbox(newClient());
    fireEvent.click(await screen.findByTestId("approval-approve"));
    await waitFor(() => expect(shownStatus("apr_1")).toBe("approved"));
    expect(fetchMock.mock.calls.some(([url, init]) => String(url).endsWith("/approvals/apr_1/approve") && init?.method === "POST")).toBe(true);
    expect(screen.getByTestId("approval-detail-announcement").textContent).toBe("Approved. Your agent can run it now.");
  });

  it("a refused decision shows the copy's sentence, with the code only in Details; the request stays", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) =>
      init?.method === "POST"
        ? json({ error: { code: "APPROVAL_EXPIRED", message: "Approval apr_1 expired." } }, 403)
        : json({ approvals: [approval("apr_1")] }),
    );
    renderInbox(newClient());
    fireEvent.click(await screen.findByTestId("approval-reject"));
    const error = await screen.findByTestId("approval-detail-error");
    expect(error.textContent).toContain("This approval request expired. Ask the agent to request it again.");
    expect(error.querySelector("details code")?.textContent).toBe("APPROVAL_EXPIRED: Approval apr_1 expired.");
    expect(shownStatus("apr_1")).toBe("pending");
  });

  it("review fix 7: a decision that lands after a sign-out changes nothing", async () => {
    let answer: (res: Response) => void = () => undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) =>
      init?.method === "POST" ? new Promise<Response>((resolve) => (answer = resolve)) : json({ approvals: [approval("apr_1")] }),
    );
    const client = newClient();
    renderInbox(client);
    fireEvent.click(await screen.findByTestId("approval-approve"));
    // the session ends while the decision is on its way
    act(() => useStudioStore.setState((state) => ({ sessionEpoch: state.sessionEpoch + 1 })));
    answer(json({ project: "acme", approval: approval("apr_1", "approved") }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(client.getQueryData<Array<{ status: string }>>(approvalsListKey("acme", "all"))?.[0]?.status).toBe("pending");
  });

  it("without a query client (a bare shell in a unit test) the hook sends nothing", () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => json({ approvals: [approval("apr_1")] }));
    render(<InboxApprovals />);
    expect(screen.queryByTestId("approval-apr_1")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
