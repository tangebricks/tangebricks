import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApprovalRequestRecord } from "../src/api.ts";
import { approvalEntry, changeEntry, filterTimeline, mergeTimeline, useTimeline, withAcceptedBy } from "../src/data/timeline.ts";
import { approvalTitle, changeCredit, timelineRow } from "../src/pages/_shared/history-items.ts";

// Story 12.15 (fixes 4 and 5): a decided deploy-approval request is an entry in History (and Overview's activity), with
// who decided and which agent asked; a suggested change that a person accepted credits both.

const approval = (over: Partial<ApprovalRequestRecord>): ApprovalRequestRecord => ({
  approvalId: "apr_1",
  projectId: "acme",
  action: "deploy",
  env: "production",
  target: null,
  blueprintRev: 4,
  planFingerprint: null,
  status: "approved",
  requestedBy: { tokenId: "mcp_1", clientName: "Claude Desktop", userId: null },
  decidedBy: "usr_priya",
  summary: {},
  createdAt: "2026-12-04T10:00:00.000Z",
  decidedAt: "2026-12-04T10:05:00.000Z",
  consumedAt: null,
  expiresAt: "2026-12-05T10:00:00.000Z",
  ...over,
});
const people = new Map([["usr_priya", { name: "Priya" }]]);
const now = Date.parse("2026-12-04T12:00:00.000Z");

afterEach(() => vi.restoreAllMocks());

describe("approval decisions in the timeline", () => {
  it("turns approved, used and rejected requests into entries; pending and expired ones are not decisions", () => {
    expect(approvalEntry(approval({}))?.decision).toBe("approved");
    expect(approvalEntry(approval({ status: "consumed" }))?.decision).toBe("approved");
    expect(approvalEntry(approval({ status: "rejected" }))?.decision).toBe("rejected");
    expect(approvalEntry(approval({ status: "pending", decidedAt: null, decidedBy: null }))).toBeNull();
    expect(approvalEntry(approval({ status: "expired", decidedAt: null, decidedBy: null }))).toBeNull();
  });

  it("names who decided, what and who asked", () => {
    const approved = approvalEntry(approval({}))!;
    expect(approvalTitle(approved)).toBe("Approved deploying revision 4 to production");
    expect(timelineRow(approved, "usr_me", now, people).secondary).toBe("Approval · Priya · asked by Claude Desktop");
    const rejected = approvalEntry(approval({ status: "rejected", decidedBy: "usr_me" }))!;
    expect(timelineRow(rejected, "usr_me", now, people).secondary).toBe("Approval · You · asked by Claude Desktop");
    // Story 13.4: the tag comes from the shared status table, as the Inbox shows a rejected request.
    expect(timelineRow(rejected, "usr_me", now, people).status).toEqual({ status: "neutral", word: "Rejected" });
  });

  it("are kept by the Deploys filter and dropped by the Changes one", () => {
    const all = mergeTimeline([], [approvalEntry(approval({}))!]);
    expect(filterTimeline(all, { type: "deploys" }, now)).toHaveLength(1);
    expect(filterTimeline(all, { type: "changes" }, now)).toHaveLength(0);
  });

  it("the timeline loads them with the changes and deploys", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      const body = url.includes("/revisions")
        ? {
            revisions: [
              {
                revision: 4,
                parentRevision: 3,
                author: { type: "agent", id: "mcp_1", client: "Claude Desktop" },
                summary: "Add a step",
                semanticHash: "h",
                createdAt: "2026-12-04T09:00:00.000Z",
              },
            ],
            hasMore: false,
          }
        : url.includes("/approvals")
          ? { approvals: [approval({}), approval({ approvalId: "apr_2", status: "pending", decidedAt: null, decidedBy: null })] }
          : url.includes("/proposals")
            ? { proposals: [{ proposalId: "p1", status: "accepted", acceptedRev: 4, reviewedBy: { type: "human", id: "usr_priya" } }] }
            : { events: [] };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const { result } = renderHook(() => useTimeline("acme", {}, now), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.entries.map((e) => e.id)).toEqual(["approval:apr_1", "rev:4"]);
    const change = result.current.data?.entries.find((e) => e.kind === "change");
    expect(change && change.kind === "change" ? changeCredit(change, "usr_me", people) : "").toBe("Suggested by Claude Desktop, accepted by Priya");
  });
});

describe("an accepted suggestion credits the agent and the person (fix 5)", () => {
  it("only on the agent's change the proposal was accepted as", () => {
    const agent = changeEntry({
      revision: 4,
      parentRevision: 3,
      author: { type: "agent", id: "mcp_1", client: "Claude Desktop" },
      summary: "",
      semanticHash: "h",
      createdAt: "2026-12-04T09:00:00.000Z",
    });
    const human = changeEntry({
      revision: 5,
      parentRevision: 4,
      author: { type: "human", id: "usr_me" },
      summary: "",
      semanticHash: "h",
      createdAt: "2026-12-04T09:10:00.000Z",
    });
    const [a, h] = withAcceptedBy([agent, human], [
      { acceptedRev: 4, reviewedBy: { type: "human", id: "usr_me" } },
      { acceptedRev: 5, reviewedBy: { type: "human", id: "usr_priya" } },
    ] as never);
    expect(changeCredit(a!, "usr_me", people)).toBe("Suggested by Claude Desktop, accepted by You");
    expect(h!.acceptedBy).toBeUndefined();
    expect(changeCredit(h!, "usr_me", people)).toBe("You");
  });
});
