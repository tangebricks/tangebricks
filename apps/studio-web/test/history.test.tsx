import { computeSemanticDiff, createEmptyBlueprint } from "@tangebricks/blueprint";
import type { BlueprintState } from "@tangebricks/blueprint";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { revertProject } from "../src/api.ts";
import type { ActivityFeedEventPayload } from "../src/api.ts";
import { auditKey } from "../src/data/audit.ts";
import { revisionDiffKey, useRevert } from "../src/data/revisions.ts";
import {
  authorKeyOf,
  changeEntry,
  deployEntry,
  filterTimeline,
  invalidateTimelineOnFrame,
  mergeTimeline,
  selectTimeline,
  TIMELINE_REVISIONS,
  timelineAuthors,
  timelineKey,
  useTimeline,
  windowTimeline,
} from "../src/data/timeline.ts";
import type { TimelineChange, TimelineFilters } from "../src/data/timeline.ts";
import { DEFAULT_VIEW, hrefForState, historySearchSchema, viewFromSearch } from "../src/navigation.ts";
import type { StudioNavigationState } from "../src/navigation.ts";
import { AuditLogTab } from "../src/pages/history/audit.tsx";
import { RevisionDetail } from "../src/pages/history/detail.tsx";
import {
  auditActionWords,
  auditActorName,
  authorKeyName,
  authorName,
  changeTitle,
  deployOutcome,
  deployTitle,
  latestRevision,
  revertConsequence,
  selectedRowId,
  timelineRow,
} from "../src/pages/history/items.ts";
import { useStudioStore } from "../src/store.ts";
import { PageHeader } from "../src/ui/page-header.tsx";
import type { RevisionSummary, StudioOrgRole } from "../src/types.ts";
import { useLiveProjectSync } from "../src/useLiveProjectSync.ts";

// Story 8.7: History as one timeline, its units. The timeline hook (its key, the merge of revisions and deploys newest
// first, the filters, a failure keeping its code), the WebSocket frames that invalidate it, the page logic (titles, rows,
// Undo only on the latest, what a revert names), the URL (filters, tab and compare in the search, unknown values
// dropped), the revision detail (viewer gating, the conflict card, the confirm naming what changes, compare), the audit
// log's words. (Story 11.17 moved the retention settings' tests to settings-project.test.tsx with the form.)

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
function withClient(client: QueryClient) {
  return ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function rev(n: number, over: Partial<RevisionSummary> = {}): RevisionSummary {
  return {
    revision: n,
    parentRevision: n - 1,
    author: { type: "human", id: "usr_1" },
    summary: `Change ${n}`,
    semanticHash: `h${n}`,
    createdAt: `2026-12-04T10:0${n}:00.000Z`,
    ops: [{ opId: `op-${n}`, type: "add_entity", entity: { name: `table${n}`, fields: [] } }],
    ...over,
  };
}

function deployEvent(id: string, at: string, over: Partial<ActivityFeedEventPayload> = {}): ActivityFeedEventPayload {
  return {
    id: `deploy_${id}`,
    type: "deploy",
    action: "environment.deploy",
    project: "acme",
    revision: 2,
    timestamp: at,
    actor: { type: "agent", id: "agent:tok_1", displayId: "agent:tok_1", client: "Claude Code" },
    summary: "Deployed r2 to production",
    details: { deployId: id, env: "production", status: "succeeded" },
    ...over,
  };
}

function signInAs(role: StudioOrgRole) {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "a@example.com", name: "A" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
    activeProjectId: "acme",
  });
}

describe("the timeline hook (AD-7)", () => {
  const now = Date.parse("2026-12-04T12:00:00.000Z");

  it("caches one list per project under ['p', project, 'timeline']", () => {
    expect(timelineKey("acme")).toEqual(["p", "acme", "timeline"]);
  });

  it("merges the revisions and the deploys into one list, newest first, asking for what the server returns", async () => {
    const urls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      urls.push(String(input));
      if (String(input).includes("/revisions")) return json({ revisions: [rev(3), rev(2), rev(1)], hasMore: false, nextBeforeRevision: null });
      return json({ events: [deployEvent("dep_1", "2026-12-04T10:02:30.000Z")] });
    });
    const { result } = renderHook(() => useTimeline("acme", {}, now), { wrapper: withClient(newClient()) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.entries.map((e) => e.id)).toEqual(["rev:3", "deploy:dep_1", "rev:2", "rev:1"]);
    // The server clamps revisions to 100 and reads the newest 100 deployments: the timeline asks for exactly that.
    expect(TIMELINE_REVISIONS).toBe(100);
    // Story 12.15: and the approval requests (their decisions are entries) and the suggested changes (who accepted one).
    expect(urls).toEqual([
      "/api/projects/acme/revisions?limit=100",
      "/api/projects/acme/activity?type=deploy&limit=100",
      "/api/projects/acme/approvals",
      "/api/projects/acme/proposals",
    ]);
    expect(result.current.data?.authors.map((a) => a.key)).toEqual(["user:usr_1", "agent:Claude Code"]);
  });

  it("derives every filter from the one cached list: changing a filter or the clock never refetches", async () => {
    let requests = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      requests += 1;
      if (String(input).includes("/revisions")) return json({ revisions: [rev(2), rev(1)], hasMore: false });
      return json({ events: [deployEvent("dep_1", "2026-11-01T00:00:00.000Z")] });
    });
    const client = newClient();
    const { result, rerender } = renderHook(({ filters, at }) => useTimeline("acme", filters, at), {
      wrapper: withClient(client),
      initialProps: { filters: {} as TimelineFilters, at: now },
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    // Story 12.15: one load is four requests (revisions, deploys, approvals, suggested changes).
    expect(requests).toBe(4);
    rerender({ filters: { type: "deploys" }, at: now });
    expect(result.current.data?.entries.map((e) => e.id)).toEqual(["deploy:dep_1"]);
    // The time filter is worked out at the clock passed in, not when the list was fetched.
    rerender({ filters: { since: "30d" }, at: Date.parse("2026-11-20T00:00:00.000Z") });
    expect(result.current.data?.entries.map((e) => e.id)).toEqual(["rev:2", "rev:1", "deploy:dep_1"]);
    rerender({ filters: { since: "30d" }, at: now });
    expect(result.current.data?.entries.map((e) => e.id)).toEqual(["rev:2", "rev:1"]);
    expect(requests).toBe(4);
    // What is cached has no filter and no time in it.
    expect(Object.keys(client.getQueryData(timelineKey("acme")) as object).sort()).toEqual(["all", "hasOlder"]);
  });

  it("keeps the list to the span both sources cover when either has older entries", () => {
    const changes = [changeEntry(rev(3)), changeEntry(rev(2))];
    const deploys = [deployEntry(deployEvent("new", "2026-12-04T10:05:00.000Z")), deployEntry(deployEvent("old", "2026-11-01T00:00:00.000Z"))];
    // Older revisions exist: a deploy older than the oldest revision loaded is not shown beside nothing.
    expect(windowTimeline(changes, deploys, { changes: true, deploys: false }).all.map((e) => e.id)).toEqual(["deploy:new", "rev:3", "rev:2"]);
    // Everything loaded: nothing is dropped.
    const whole = windowTimeline(changes, deploys, { changes: false, deploys: false });
    expect(whole.all).toHaveLength(4);
    expect(whole.hasOlder).toBe(false);
    // Older deploys exist: changes older than the oldest deploy loaded are dropped.
    expect(windowTimeline(changes, [deploys[0]!], { changes: false, deploys: true }).all.map((e) => e.id)).toEqual(["deploy:new"]);
  });

  it("fails with the wire code, so the page shows the copy's sentence, Retry and Details", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => json({ error: { code: "FORBIDDEN_PROJECT", message: "no" } }, 403));
    const { result } = renderHook(() => useTimeline("acme", {}, now), { wrapper: withClient(newClient()) });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect((result.current.error as { code?: string }).code).toBe("FORBIDDEN_PROJECT");
  });

  it("filters by author, type and time; the full list and the authors stay known", () => {
    const changes = [changeEntry(rev(2, { author: { type: "agent", id: "agent:tok_1", client: "Claude Code" } })), changeEntry(rev(1))];
    const deploys = [deployEntry(deployEvent("dep_1", "2026-12-01T00:00:00.000Z"))];
    const all = mergeTimeline(changes, deploys);
    expect(filterTimeline(all, { type: "changes" }, now).map((e) => e.id)).toEqual(["rev:2", "rev:1"]);
    expect(filterTimeline(all, { type: "deploys" }, now).map((e) => e.id)).toEqual(["deploy:dep_1"]);
    expect(filterTimeline(all, { author: "agent:Claude Code" }, now).map((e) => e.id)).toEqual(["rev:2", "deploy:dep_1"]);
    expect(filterTimeline(all, { since: "24h" }, now).map((e) => e.id)).toEqual(["rev:2", "rev:1"]);
    expect(filterTimeline(all, { since: "7d", type: "deploys" }, now).map((e) => e.id)).toEqual(["deploy:dep_1"]);
    expect(timelineAuthors(all).map((a) => a.key)).toEqual(["agent:Claude Code", "user:usr_1"]);
    expect(authorKeyOf({ type: "human", id: "user:usr_1" })).toBe("user:usr_1");
    expect(selectTimeline({ all, hasOlder: false }, { author: "user:usr_1" }, now).entries.map((e) => e.id)).toEqual(["rev:1"]);
  });

  it("gives an agent one author key whether its revision or its deploy (the activity's actor) names it", () => {
    // A revision as the revisions endpoint has it, and a deploy as the activity endpoint has it, by the same token.
    const change = changeEntry(rev(2, { author: { type: "agent", id: "mcp_tok_1", client: "Claude Desktop" } }));
    const deploy = deployEntry(
      deployEvent("dep_1", "2026-12-04T10:05:00.000Z", {
        actor: { type: "agent", id: "mcp_tok_1", displayId: "agent:mcp_tok_1", client: "Claude Desktop" },
      }),
    );
    const prefixed = deployEntry(
      deployEvent("dep_2", "2026-12-04T10:06:00.000Z", { actor: { type: "agent", id: "agent:Claude Desktop", displayId: "agent:Claude Desktop" } }),
    );
    expect(new Set([change.authorKey, deploy.authorKey, prefixed.authorKey])).toEqual(new Set(["agent:Claude Desktop"]));
    expect(timelineAuthors(mergeTimeline([change], [deploy, prefixed]))).toHaveLength(1);
    // A person: the revision's bare id and the activity's `user:` id are one key too.
    const person = changeEntry(rev(1, { author: { type: "human", id: "usr_9" } }));
    const personDeploy = deployEntry(deployEvent("dep_3", "2026-12-04T10:07:00.000Z", { actor: { type: "human", id: "user:usr_9", displayId: "user:usr_9" } }));
    expect(person.authorKey).toBe(personDeploy.authorKey);
  });

  it("never polls: the query has no refetchInterval", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      String(input).includes("/revisions") ? json({ revisions: [], hasMore: false }) : json({ events: [] }),
    );
    const client = newClient();
    const { result } = renderHook(() => useTimeline("acme", {}, now), { wrapper: withClient(client) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const query = client.getQueryCache().find({ queryKey: timelineKey("acme") })!;
    for (const observer of query.observers) expect(observer.options.refetchInterval).toBeFalsy();
  });
});

describe("the project WebSocket's frames refresh the timeline once", () => {
  const empty = { all: [], hasOlder: false };

  it("revision and deploy frames mark the timeline and the audit log stale; other frames don't", () => {
    const client = newClient();
    const seed = () => {
      client.setQueryData(timelineKey("acme"), empty);
      client.setQueryData(auditKey("acme", 50), []);
    };
    for (const frame of [{ type: "revision", revision: 9 }, { type: "deploy" }, { type: "connected", currentRevision: 9 }]) {
      seed();
      invalidateTimelineOnFrame(client, "acme", frame);
      expect(client.getQueryState(timelineKey("acme"))?.isInvalidated, frame.type).toBe(true);
      expect(client.getQueryState(auditKey("acme", 50))?.isInvalidated, frame.type).toBe(true);
    }
    for (const frame of [{ type: "catchup", revisions: [] }, { type: "proposal" }, { type: "telemetry" }, { type: "log" }, null, "revision"]) {
      seed();
      invalidateTimelineOnFrame(client, "acme", frame);
      expect(client.getQueryState(timelineKey("acme"))?.isInvalidated, JSON.stringify(frame)).toBe(false);
    }
    expect(() => invalidateTimelineOnFrame(null, "acme", { type: "revision" })).not.toThrow();
  });

  it("a reconnect (connected, then catchup) loads the timeline once, and not at all before the first load", async () => {
    let requests = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      requests += 1;
      return String(input).includes("/revisions") ? json({ revisions: [rev(1)], hasMore: false }) : json({ events: [] });
    });
    const client = newClient();
    // Nothing cached yet: the frames leave the first load to the page.
    invalidateTimelineOnFrame(client, "acme", { type: "connected", currentRevision: 1 });
    expect(requests).toBe(0);
    const { result } = renderHook(() => useTimeline("acme", {}, Date.now()), { wrapper: withClient(client) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    // Story 12.15: one load is four requests.
    expect(requests).toBe(4);
    invalidateTimelineOnFrame(client, "acme", { type: "connected", currentRevision: 1 });
    invalidateTimelineOnFrame(client, "acme", { type: "catchup", revisions: [] });
    await waitFor(() => expect(result.current.isFetching).toBe(false));
    expect(requests).toBe(8);
  });

  it("the person's own revert refreshes once, whether its revision frame comes before or after the answer", async () => {
    let requests = 0;
    let latest = 1;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/revert") && init?.method === "POST") {
        latest += 1;
        return json({ revision: latest, semanticHash: "h", readiness: {} });
      }
      requests += 1;
      if (url.includes("/revisions")) return json({ revisions: Array.from({ length: latest }, (_, i) => rev(latest - i)), hasMore: false });
      return json({ events: [] });
    });
    const client = newClient();
    const { result } = renderHook(() => ({ timeline: useTimeline("acme", {}, Date.now()), revert: useRevert("acme") }), { wrapper: withClient(client) });
    await waitFor(() => expect(result.current.timeline.isSuccess).toBe(true));
    const before = requests;

    // The answer first, then the frame: one load.
    await act(async () => {
      await result.current.revert.mutateAsync({ targetRevision: 0, baseRevision: 1 });
    });
    invalidateTimelineOnFrame(client, "acme", { type: "revision", revision: 2 });
    await waitFor(() => expect(result.current.timeline.data?.all.some((e) => e.id === "rev:2")).toBe(true));
    await waitFor(() => expect(result.current.timeline.isFetching).toBe(false));
    // Story 12.15: one load is four requests.
    expect(requests - before).toBe(4);

    // The frame first (it loads), then the answer: the answer adds no load.
    const mid = requests;
    latest = 3;
    invalidateTimelineOnFrame(client, "acme", { type: "revision", revision: 3 });
    await waitFor(() => expect(result.current.timeline.data?.all.some((e) => e.id === "rev:3")).toBe(true));
    latest = 2;
    await act(async () => {
      await result.current.revert.mutateAsync({ targetRevision: 1, baseRevision: 2 });
    });
    await waitFor(() => expect(result.current.timeline.isFetching).toBe(false));
    expect(requests - mid).toBe(4);
  });

  it("the live sync hook passes each frame to it", () => {
    signInAs("owner");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 404 }));
    const sockets: Array<{ emit: (frame: unknown) => void }> = [];
    class FakeSocket {
      listeners: Record<string, Array<(event?: unknown) => void>> = {};
      close = vi.fn();
      constructor() {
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
    client.setQueryData(timelineKey("acme"), empty);
    function Live() {
      useLiveProjectSync(true, { proposals: false });
      return null;
    }
    render(
      <QueryClientProvider client={client}>
        <Live />
      </QueryClientProvider>,
    );
    expect(client.getQueryState(timelineKey("acme"))?.isInvalidated).toBe(false);
    act(() => sockets[0]!.emit({ type: "deploy", project: "acme" }));
    expect(client.getQueryState(timelineKey("acme"))?.isInvalidated).toBe(true);
  });
});

describe("the timeline's page logic", () => {
  const now = Date.parse("2026-12-04T10:10:00.000Z");

  it("titles a change from its ops, in plain words", () => {
    expect(changeTitle({ summary: "x", ops: [] })).toBe("x");
    expect(changeTitle({ summary: "", ops: [] })).toBe("Changed nothing");
    expect(changeTitle(changeEntry(rev(1)))).toBe("Add the table1 data table");
    const two = changeEntry(rev(2, { ops: [...rev(2).ops!, { opId: "b", type: "enable_brick", brickId: "email", config: {} }] }));
    expect(changeTitle(two)).toBe("Add the table2 data table and 1 more change");
    expect(changeTitle({ summary: "Revert to revision 3", ops: two.ops })).toBe("Went back to revision 3");
  });

  it("titles a deploy by where it went and how it ended", () => {
    const ok = deployEntry(deployEvent("d1", "2026-12-04T10:00:00.000Z"));
    expect(deployTitle(ok)).toBe("Deployed revision 2 to production");
    expect(deployOutcome(ok)).toBeNull();
    const failed = { ...ok, status: "failed" };
    expect(deployTitle(failed)).toBe("Deploying revision 2 to production failed");
    expect(deployOutcome(failed)).toEqual({ status: "danger", word: "Failed" });
    expect(deployTitle({ ...ok, action: "environment.rollback", env: "sandbox" })).toBe("Rolled back the sandbox to revision 2");
  });

  it("a row carries the title, the type, who and the revision, and the age", () => {
    expect(timelineRow(changeEntry(rev(3)), "usr_1", now)).toEqual({
      id: "rev:3",
      title: "Add the table3 data table",
      secondary: "Change · You · revision 3",
      meta: "7 min ago",
    });
    const deploy = deployEntry(deployEvent("d1", "2026-12-04T10:09:30.000Z", { details: { deployId: "d1", env: "preview", status: "failed" } }));
    expect(timelineRow(deploy, "usr_1", now)).toMatchObject({
      id: "deploy:d1",
      secondary: "Deploy · Claude Code",
      meta: "just now",
      status: { status: "danger", word: "Failed" },
    });
    // Story 12.15: a person is named, never shown by id; one the org's people don't name is "Someone".
    expect(authorName({ type: "human", id: "usr_2" }, "usr_1")).toBe("Someone");
    expect(authorName({ type: "human", id: "usr_2" }, "usr_1", new Map([["usr_2", { name: "Priya" }]]))).toBe("Priya");
  });

  it("selects a revision by path and a deploy by its search param; Undo belongs to the newest revision", () => {
    expect(selectedRowId("4", undefined)).toBe("rev:4");
    expect(selectedRowId(null, "d1")).toBe("deploy:d1");
    expect(selectedRowId(null, undefined)).toBeNull();
    const all = mergeTimeline([changeEntry(rev(2)), changeEntry(rev(5)), changeEntry(rev(3))], [deployEntry(deployEvent("d", "2026-12-05T00:00:00.000Z"))]);
    expect(latestRevision(all)).toBe(5);
    expect(latestRevision([])).toBeNull();
  });

  it("a revert's confirm names what changes", () => {
    expect(revertConsequence(2, 5, { sentence: "Deletes the table Invoices", details: [] })).toBe(
      "Studio makes a new revision that deletes the table Invoices. The 3 changes made after revision 2 stay in History.",
    );
    expect(revertConsequence(4, 5, null)).toBe(
      "Studio makes a new revision that puts your app back as it was at revision 4. The 1 change made after revision 4 stays in History.",
    );
  });

  it("says what audit entries mean, keeping who did them", () => {
    expect(auditActionWords("project.revert")).toBe("Went back to an earlier revision");
    expect(auditActionWords("environment.promote")).toBe("Promoted to production");
    // Story 8.14: the names studio-api writes for suggested changes and approval requests.
    expect(auditActionWords("project.proposal.create")).toBe("Suggested a change");
    expect(auditActionWords("project.proposal.accept")).toBe("Accepted a suggested change");
    expect(auditActionWords("project.proposal.partially_accept")).toBe("Accepted part of a suggested change");
    expect(auditActionWords("project.approval.request")).toBe("Asked for approval");
    expect(auditActionWords("project.approval.approve")).toBe("Approved a request");
    expect(auditActionWords("project.approval.consume")).toBe("Used an approval");
    expect(auditActionWords("mcp.deploy_apply")).toBe("Asked to deploy from a coding agent");
    expect(auditActionWords("cloudflare_token.use")).toBe("Used the Cloudflare connection");
    // any other changing MCP tool call (Studio logs each as mcp.<tool>) gets the plain fallback, not its name read out
    expect(auditActionWords("mcp.enable_brick")).toBe("Used a coding agent tool");
    expect(auditActionWords("cloudflare_token.verify_and_save")).toBe("Changed the Cloudflare connection");
    // Story 16.8
    expect(auditActionWords("org.export")).toBe("Downloaded the organization's data");
    expect(auditActionWords("org.delete")).toBe("Deleted the organization");
    expect(auditActionWords("org.delete", "account_deleted")).toBe("Deleted with the account of its only member");
    expect(auditActionWords("org.member.remove", "account_deleted")).toBe("Left: the person deleted their account");
    expect(auditActionWords("org.member.invite_cancel")).toBe("Cancelled an invite");
    expect(auditActionWords("custom.thing_done")).toBe("Custom thing done");
    expect(auditActorName({ actor: "user:usr_1", actorId: "usr_1", actorType: "human" }, "usr_1")).toBe("You");
    expect(auditActorName({ actor: "agent:Claude Code", actorId: "tok", actorType: "agent" }, "usr_1")).toBe("Claude Code");
  });
});

describe("History's URL (AD-2)", () => {
  it("keeps known filters, the tab and a revision number; drops unknown values and defaults", () => {
    expect(historySearchSchema.parse({ tab: "audit", type: "deploys", since: "7d", author: "agent:Claude Code", compare: "3", deploy: "d1" })).toEqual({
      tab: "audit",
      type: "deploys",
      since: "7d",
      author: "agent:Claude Code",
      compare: "3",
      deploy: "d1",
    });
    expect(historySearchSchema.parse({ tab: "timeline", type: "bogus", since: "1y", compare: "three", extra: "x" })).toEqual({});
    expect(historySearchSchema.parse({ compare: "007" }).compare).toBe("7");
  });

  it("mirrors into the store's view and back, so a navigation the store asks for keeps them", () => {
    const search = { tab: "audit", author: "user:usr_1", type: "changes", since: "24h", compare: "2" };
    const view = viewFromSearch("history", search, DEFAULT_VIEW);
    expect(view).toMatchObject({ historyTab: "audit", historyAuthor: "user:usr_1", historyType: "changes", historySince: "24h", historyCompare: "2" });
    const state: StudioNavigationState = {
      activeOrgId: "org_1",
      orgs: [],
      activeProjectId: "acme",
      activeNav: "history",
      selection: { kind: "revision", id: "4" },
      activeWorkflowId: null,
      runHistoryDrawerOpen: false,
      activeProposalId: null,
      requestedProposalId: null,
      view,
    };
    expect(hrefForState(state)).toBe("/p/acme/history/4?tab=audit&author=user%3Ausr_1&type=changes&since=24h&compare=2");
    // a deploy is selected only when no revision is
    const deploy = { ...state, selection: null, view: { ...view, historyDeploy: "d1", historyCompare: "" } };
    expect(hrefForState(deploy)).toBe("/p/acme/history?tab=audit&author=user%3Ausr_1&type=changes&since=24h&deploy=d1");
  });
});

/** A blueprint with one data table, for diffs. */
function withTable(name: string): BlueprintState {
  const empty = createEmptyBlueprint("acme");
  return { ...empty, entities: [{ name, fields: [], workspaceScoped: false }] } as unknown as BlueprintState;
}

describe("the revision detail", () => {
  const changes: TimelineChange[] = [changeEntry(rev(4)), changeEntry(rev(3)), changeEntry(rev(2)), changeEntry(rev(1))];

  function renderDetail(
    role: StudioOrgRole,
    revision: number,
    fetchImpl: (url: string, init?: RequestInit) => Promise<Response>,
    options: { compare?: number | null; latest?: number; focusHeading?: boolean } = {},
  ) {
    signInAs(role);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => fetchImpl(String(input), init));
    const client = newClient();
    const onReverted = vi.fn();
    const onCompare = vi.fn();
    const onReviewLatest = vi.fn();
    const onHeadingFocused = vi.fn();
    const change = changes.find((c) => c.revision === revision)!;
    const element = (latest: number) => (
      <RevisionDetail
        project="acme"
        change={change}
        changes={changes.filter((c) => c.revision <= latest)}
        latest={latest}
        compare={options.compare ?? null}
        onCompare={onCompare}
        onReverted={onReverted}
        onReviewLatest={onReviewLatest}
        focusHeading={options.focusHeading ?? false}
        onHeadingFocused={onHeadingFocused}
        userId="usr_1"
        now={Date.parse("2026-12-04T10:10:00.000Z")}
      />
    );
    const view = render(element(options.latest ?? 3), { wrapper: withClient(client) });
    return { client, onReverted, onCompare, onReviewLatest, onHeadingFocused, setLatest: (latest: number) => view.rerender(element(latest)) };
  }

  const addsTable = json({ project: "acme", fromRevision: 2, toRevision: 3, diff: computeSemanticDiff(createEmptyBlueprint("acme"), withTable("invoices")) });
  const removesTable = () =>
    json({ project: "acme", fromRevision: 3, toRevision: 1, diff: computeSemanticDiff(withTable("invoices"), createEmptyBlueprint("acme")) });
  const revertBodies = (bodies: string[]) => bodies.map((b) => JSON.parse(b) as unknown);

  it("shows what the change did in plain words, and Undo on the latest revision", async () => {
    renderDetail("builder", 3, async () => addsTable.clone());
    await waitFor(() => expect(screen.getByTestId("history-detail-diff")?.textContent).toContain("Adds the table Invoices."));
    expect(screen.getByTestId("history-undo")?.textContent).toContain("Undo this change");
    expect(screen.queryByTestId("history-revert")).toBeNull();
  });

  it("Undo reverts the latest revision to its parent, based on the latest, and hands back the new revision", async () => {
    const bodies: string[] = [];
    const { onReverted } = renderDetail("builder", 3, async (url, init) => {
      if (url.endsWith("/revert")) {
        bodies.push(String(init?.body));
        return json({ project: "acme", revision: 4, state: {}, semanticHash: "h", readiness: {} });
      }
      return addsTable.clone();
    });
    fireEvent.click(screen.getByTestId("history-undo"));
    await waitFor(() => expect(onReverted).toHaveBeenCalledWith(4));
    expect(revertBodies(bodies)).toEqual([{ targetRevision: 2, baseRevision: 3 }]);
  });

  it("a conflict shows the card with Review the latest change: it sends nothing again, even after a newer revision arrives", async () => {
    const bodies: string[] = [];
    const { onReviewLatest, setLatest } = renderDetail("builder", 3, async (url, init) => {
      if (url.endsWith("/revert")) {
        bodies.push(String(init?.body));
        return json({ error: { code: "CONFLICT", message: "Base revision 3 does not match current revision 4" } }, 409);
      }
      return addsTable.clone();
    });
    fireEvent.click(screen.getByTestId("history-undo"));
    const card = await screen.findByTestId("history-conflict");
    expect(card?.textContent).toContain("This change wasn't undone.");
    expect(card?.textContent).toContain("Someone else changed the project at the same time.");
    expect(card.getAttribute("data-code")).toBe("CONFLICT: Base revision 3 does not match current revision 4");
    expect(card.querySelector("details")?.textContent).toContain("CONFLICT");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    // The teammate's revision 4 reaches the page; the card's action still only asks the page to show it.
    setLatest(4);
    fireEvent.click(screen.getByRole("button", { name: "Review the latest change" }));
    expect(onReviewLatest).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByTestId("history-conflict")).toBeNull());
    expect(revertBodies(bodies)).toEqual([{ targetRevision: 2, baseRevision: 3 }]);
  });

  it("any other refusal's Try again sends exactly what was sent, never a newer base", async () => {
    const bodies: string[] = [];
    renderDetail("builder", 3, async (url, init) => {
      if (url.endsWith("/revert")) {
        bodies.push(String(init?.body));
        return json({ error: { code: "REQUEST_FAILED", message: "upstream timeout" } }, 503);
      }
      return addsTable.clone();
    });
    fireEvent.click(screen.getByTestId("history-undo"));
    await screen.findByTestId("history-conflict");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(revertBodies(bodies)).toEqual([
      { targetRevision: 2, baseRevision: 3 },
      { targetRevision: 2, baseRevision: 3 },
    ]);
  });

  it("Revert to this on an older revision asks first, naming what changes", async () => {
    const bodies: string[] = [];
    const { onReverted } = renderDetail("builder", 1, async (url, init) => {
      if (url.endsWith("/revert")) {
        bodies.push(String(init?.body));
        return json({ project: "acme", revision: 4, state: {}, semanticHash: "h", readiness: {} });
      }
      if (url.includes("from=3&to=1")) return removesTable();
      return addsTable.clone();
    });
    expect(screen.queryByTestId("history-undo")).toBeNull();
    await waitFor(() => expect(screen.getByTestId("history-revert").getAttribute("aria-disabled")).not.toBe("true"));
    fireEvent.click(screen.getByTestId("history-revert"));
    const dialog = await screen.findByRole("dialog", { name: "Go back to revision 1?" });
    expect(dialog?.textContent).toContain("Studio makes a new revision that deletes the table Invoices. The 2 changes made after revision 1 stay in History.");
    expect(bodies).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Revert to revision 1" }));
    await waitFor(() => expect(onReverted).toHaveBeenCalledWith(4));
    expect(revertBodies(bodies)).toEqual([{ targetRevision: 1, baseRevision: 3 }]);
  });

  it("a newer revision arriving while the confirm is open says so, and sends nothing until it is opened again", async () => {
    const bodies: string[] = [];
    const urls: string[] = [];
    const { setLatest } = renderDetail("builder", 1, async (url, init) => {
      urls.push(url);
      if (url.endsWith("/revert")) {
        bodies.push(String(init?.body));
        return json({ project: "acme", revision: 5, state: {}, semanticHash: "h", readiness: {} });
      }
      if (url.includes("to=1")) return removesTable();
      return addsTable.clone();
    });
    await waitFor(() => expect(screen.getByTestId("history-revert").getAttribute("aria-disabled")).not.toBe("true"));
    fireEvent.click(screen.getByTestId("history-revert"));
    await screen.findByRole("dialog", { name: "Go back to revision 1?" });
    setLatest(4);
    const stale = await screen.findByTestId("history-revert-stale");
    expect(stale.textContent).toContain("Someone made a new change (revision 4) while this was open.");
    expect(screen.queryByRole("button", { name: "Revert to revision 1" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(bodies).toEqual([]);
    // Opened again: it names the change from revision 4 and sends revision 4 as the base.
    await waitFor(() => expect(screen.getByTestId("history-revert").getAttribute("aria-disabled")).not.toBe("true"));
    fireEvent.click(screen.getByTestId("history-revert"));
    await screen.findByRole("dialog", { name: "Go back to revision 1?" });
    expect(urls).toContain("/api/projects/acme/diff?from=4&to=1");
    fireEvent.click(screen.getByRole("button", { name: "Revert to revision 1" }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(revertBodies(bodies)).toEqual([{ targetRevision: 1, baseRevision: 4 }]);
  });

  it("takes focus on its heading when asked (after a revert), and says it did", async () => {
    const { onHeadingFocused } = renderDetail("builder", 3, async () => addsTable.clone(), { focusHeading: true });
    const heading = screen.getByTestId("history-detail-title");
    expect(heading.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(heading);
    expect(onHeadingFocused).toHaveBeenCalledTimes(1);
  });

  it("a viewer sees Undo disabled, with the role helper's reason", async () => {
    renderDetail("viewer", 3, async () => addsTable.clone());
    const undo = screen.getByTestId("history-undo");
    expect(undo.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getAllByText("Viewers can't change this project. Ask an owner, admin or builder.").length).toBeGreaterThan(0);
  });

  it("compares with another revision through the diff endpoint, oldest to newest; the same revision is not offered", async () => {
    const urls: string[] = [];
    renderDetail(
      "builder",
      3,
      async (url) => {
        urls.push(url);
        return addsTable.clone();
      },
      { compare: 1 },
    );
    await waitFor(() => expect(screen.getByTestId("history-compare-diff")?.textContent).toContain("Adds the table Invoices."));
    expect(screen.getByTestId("history-compare")?.textContent).toContain("From revision 1 to revision 3");
    expect(urls).toContain("/api/projects/acme/diff?from=1&to=3");
  });

  it("keys a diff ['p', project, 'revisions', 'diff', from, to]", () => {
    expect(revisionDiffKey("acme", 1, 3)).toEqual(["p", "acme", "revisions", "diff", 1, 3]);
  });
});

describe("the revert request", () => {
  it("sends the target and the base, and keeps a refusal's code with its issues as the message", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      json({ error: { code: "VALIDATION_FAILED", issues: [{ code: "INVALID_TARGET_REVISION", message: "targetRevision 9 must be below 4" }] } }, 422),
    );
    await expect(revertProject("acme", 9, 4)).rejects.toMatchObject({ code: "VALIDATION_FAILED", status: 422, message: "targetRevision 9 must be below 4" });
  });

  it("refreshes the timeline once it succeeds; a refusal changes nothing", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => json({ project: "acme", revision: 4, state: {}, semanticHash: "h", readiness: {} }));
    const client = newClient();
    client.setQueryData(timelineKey("acme"), { all: [], hasOlder: false });
    const { result } = renderHook(() => useRevert("acme"), { wrapper: withClient(client) });
    await act(async () => {
      await result.current.mutateAsync({ targetRevision: 2, baseRevision: 3 });
    });
    expect(client.getQueryState(timelineKey("acme"))?.isInvalidated).toBe(true);
  });
});

describe("the audit log tab", () => {
  const entry = (i: number) => ({
    id: `a${i}`,
    ts: "2026-12-04T10:00:00.000Z",
    createdAt: "2026-12-04T10:00:00.000Z",
    orgId: "org_1",
    projectId: "acme",
    actor: "user:usr_1",
    actorType: "human",
    actorId: "usr_1",
    action: "project.ops",
    targetRef: null,
    metadata: {},
    ipHash: "",
  });

  it("a Show more that fails keeps the entries already shown, with the failure and Try again under them", async () => {
    signInAs("builder");
    let failNext = false;
    const limits: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      // Story 12.15: the org's members (who the entries name) load too; only the audit log's requests are counted.
      if (String(input).includes("/members")) return json({ members: [] });
      const limit = new URL(String(input), "http://x").searchParams.get("limit") ?? "";
      limits.push(limit);
      if (failNext) return json({ error: { code: "REQUEST_FAILED", message: "upstream timeout" } }, 503);
      return json({ auditLogs: Array.from({ length: Number(limit) }, (_, i) => entry(i)) });
    });
    render(<AuditLogTab project="acme" userId="usr_1" now={Date.parse("2026-12-04T10:10:00.000Z")} />, { wrapper: withClient(newClient()) });
    await waitFor(() => expect(screen.getAllByTestId("history-audit-entry")).toHaveLength(50));
    failNext = true;
    fireEvent.click(screen.getByTestId("history-audit-more"));
    const inline = await screen.findByTestId("history-audit-more-error");
    expect(inline.textContent).toContain("Try again");
    expect(screen.getAllByTestId("history-audit-entry")).toHaveLength(50);
    expect(screen.queryByTestId("history-audit-more")).toBeNull();
    failNext = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getAllByTestId("history-audit-entry")).toHaveLength(100));
    expect(screen.queryByTestId("history-audit-more-error")).toBeNull();
    expect(limits[0]).toBe("50");
    expect(limits.at(-1)).toBe("100");
  });
});

describe("the page's tabs control a tab panel", () => {
  it("renders the selected tab's content as a tabpanel labelled by its tab and controlled by it", () => {
    render(
      <PageHeader
        title="History"
        tabs={{
          label: "History",
          value: "audit",
          onValueChange: () => undefined,
          items: [
            { value: "timeline", label: "Timeline" },
            { value: "audit", label: "Audit log" },
          ],
          panel: <p>Audit content</p>,
        }}
      />,
    );
    const panel = screen.getByRole("tabpanel");
    expect(panel.textContent).toBe("Audit content");
    const tab = screen.getByRole("tab", { name: "Audit log" });
    expect(tab.getAttribute("aria-controls")).toBe(panel.id);
    expect(panel.getAttribute("aria-labelledby")).toBe(tab.id);
  });

  it("without a panel, the header is as it was: tabs only", () => {
    render(<PageHeader title="Inbox" tabs={{ label: "Inbox", value: "a", onValueChange: () => undefined, items: [{ value: "a", label: "A" }] }} />);
    expect(screen.getByRole("tab", { name: "A" })).toBeTruthy();
    expect(screen.queryByRole("tabpanel")).toBeNull();
  });
});

describe("an author named only in the URL", () => {
  it("is named from its key, so the filter can keep it", () => {
    expect(authorKeyName("agent:Claude Desktop", "usr_1")).toBe("Claude Desktop");
    expect(authorKeyName("user:usr_1", "usr_1")).toBe("You");
    expect(authorKeyName("user:usr_7", "usr_1")).toBe("Someone");
    expect(authorKeyName("user:usr_7", "usr_1", new Map([["usr_7", { name: null, email: "sam@example.com" }]]))).toBe("sam");
  });
});
