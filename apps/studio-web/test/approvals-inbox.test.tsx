import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalRequestRecord } from "../src/api.ts";
import { approvalSentence, approvalTitle, expiryLabel } from "../src/copy/approvals.ts";
import { approvalsListKey, invalidateApprovals, useApprovals } from "../src/data/approvals.ts";
import { inboxCount } from "../src/shell/sidebar-items.ts";
import { CountBadge } from "../src/ui/count-badge.tsx";
import { DEFAULT_VIEW, hrefForState, inboxSearchSchema, viewFromSearch } from "../src/navigation.ts";
import type { StudioNavigationState } from "../src/navigation.ts";
import { ApprovalDetail } from "../src/pages/inbox/approval-detail.tsx";
import { effectiveStatus, nextExpiry } from "../src/data/approvals.ts";
import { approvalRow, boundPlanOf, codeReviewTarget, fullHashesOf, tokenLabel } from "../src/pages/inbox/approvals.ts";
import { InboxPage } from "../src/pages/inbox/index.tsx";
import { relativeAge } from "../src/copy/time.ts";
import { entryRow, findEntry, inboxEntries } from "../src/pages/inbox/items.ts";
import { useStudioStore } from "../src/store.ts";
import type { ProposalRecord, StudioOrgRole } from "../src/types.ts";

// Story 8.5: approval requests in Inbox. The row (agent, kind, title, age, Risky and expiry tags), the kind filter and
// the mixed list, the detail (one sentence, environment, risk, the bound plan from the stored summary, the countdown),
// Approve and Reject through the approvals hook, a refusal's copy, the expiry at zero, a viewer's disabled actions, and
// the URL's `kind`.

const navigateSpy = vi.fn();
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => navigateSpy,
}));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
const withClient = (client: QueryClient) =>
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };

const NOW = Date.parse("2026-12-06T10:00:00.000Z");
const HOUR = 3_600_000;

function approval(over: Partial<ApprovalRequestRecord> = {}): ApprovalRequestRecord {
  return {
    approvalId: "apr_prod",
    projectId: "acme",
    action: "deploy",
    env: "production",
    target: null,
    blueprintRev: 42,
    planFingerprint: "fp",
    status: "pending",
    requestedBy: { tokenId: "tok_1", clientName: "Claude Code", userId: null },
    decidedBy: null,
    summary: {
      planAction: "update",
      revision: 42,
      deployedRev: 40,
      buildHash: "b".repeat(64),
      migrations: [
        { name: "0003_drop_legacy.sql", sha256: "c".repeat(64), bytes: 40, destructive: true, sql: "DROP TABLE legacy;" },
        { name: "0004_add_due.sql", sha256: "d".repeat(64), bytes: 51, destructive: false },
      ],
      destructiveWarnings: 1,
      confirmDestructive: true,
    },
    createdAt: new Date(NOW - 5 * 60_000).toISOString(),
    decidedAt: null,
    consumedAt: null,
    expiresAt: new Date(NOW + 3 * HOUR + 20 * 60_000).toISOString(),
    risk: { level: "risky", reasons: ["Deploys to production", "Runs a migration that can delete the table legacy"] },
    ...over,
  };
}

function proposal(over: Partial<ProposalRecord> = {}): ProposalRecord {
  return {
    proposalId: "prop_1",
    project: "acme",
    baseRev: 41,
    actor: { type: "agent", id: "agent:claude-code", client: "Claude Code" },
    ops: [{ opId: "op-a", type: "add_entity", entity: { name: "invoices", fields: [{ name: "number", type: "text" }] } }],
    summary: "Add invoices",
    status: "pending",
    createdAt: new Date(NOW - 10 * 60_000).toISOString(),
    ...over,
  } as ProposalRecord;
}

function setRole(role: StudioOrgRole) {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "a@example.com", name: "A" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
    activeProjectId: "acme",
  });
}

function renderDetail(a: ApprovalRequestRecord, now = NOW) {
  const client = newClient();
  const view = render(<ApprovalDetail project="acme" approval={a} now={now} />, { wrapper: withClient(client) });
  return { client, ...view };
}

beforeEach(() => setRole("builder"));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  navigateSpy.mockReset();
});

describe("the words: title, sentence and countdown", () => {
  it("titles match the server's Inbox titles; the sentence names the agent, the revision and the environment", () => {
    expect(approvalTitle("deploy", "production", null)).toBe("Deploy to production");
    expect(approvalTitle("revert", null, "12")).toBe("Revert to revision 12");
    expect(approvalTitle("sandbox_deploy", "sandbox", null)).toBe("Deploy the sandbox");
    expect(approvalSentence("Claude Code", "deploy", "production", null, 42)).toBe("Claude Code asks to deploy revision 42 to production.");
    expect(approvalSentence("Claude Code", "rollback", "preview", null, 3)).toBe("Claude Code asks to roll back preview.");
  });

  it("review fix 7: counts down in whole minutes rounded up, as hours and minutes from an hour, never 60 min", () => {
    const left = (ms: number) => expiryLabel(new Date(NOW + ms).toISOString(), NOW);
    const MIN = 60_000;
    expect(left(3 * HOUR + 20 * MIN)).toBe("Expires in 3 h 20 min");
    expect(left(59 * MIN + 59_000)).toBe("Expires in 1 h");
    expect(left(60 * MIN)).toBe("Expires in 1 h");
    expect(left(60 * MIN + 1)).toBe("Expires in 1 h 1 min");
    expect(left(HOUR + 59 * MIN)).toBe("Expires in 1 h 59 min");
    expect(left(HOUR + 58 * MIN + 30_000)).toBe("Expires in 1 h 59 min");
    expect(left(HOUR + 59 * MIN + 30_000)).toBe("Expires in 2 h");
    expect(left(12 * MIN)).toBe("Expires in 12 min");
    expect(left(30_000)).toBe("Expires in 1 min");
    expect(left(0)).toBe("Expired");
    expect(left(-1)).toBe("Expired");
  });

  it("a pending request past its expiry reads expired before the server says so; the soonest expiry wakes the page", () => {
    const a = approval();
    expect(effectiveStatus(a, NOW)).toBe("pending");
    expect(effectiveStatus(a, Date.parse(a.expiresAt))).toBe("expired");
    expect(effectiveStatus({ ...a, status: "approved" }, Date.parse(a.expiresAt) - 1)).toBe("approved");
    // review fix 8: as the server's rowStatus: an approved request not used by its expiry is expired; used is used
    expect(effectiveStatus({ ...a, status: "approved" }, Date.parse(a.expiresAt))).toBe("expired");
    expect(effectiveStatus({ ...a, status: "approved", consumedAt: new Date(NOW).toISOString() }, Date.parse(a.expiresAt))).toBe("consumed");
    expect(effectiveStatus({ ...a, status: "rejected" }, Date.parse(a.expiresAt))).toBe("rejected");
    expect(nextExpiry([{ ...a, status: "approved" }], NOW)).toBe(Date.parse(a.expiresAt));
    const later = approval({ approvalId: "apr_later", expiresAt: new Date(NOW + 10 * HOUR).toISOString() });
    expect(nextExpiry([later, a], NOW)).toBe(Date.parse(a.expiresAt));
    expect(nextExpiry([later, a], Date.parse(a.expiresAt))).toBe(Date.parse(later.expiresAt));
    expect(nextExpiry([{ ...a, status: "rejected" }], NOW)).toBeNull();
  });
});

describe("the list: rows, the mixed order and the kind filter", () => {
  it("an approval row: title, agent and kind, Risky and expiry tags, the age; done rows lead with what happened", () => {
    expect(approvalRow(approval(), NOW, relativeAge)).toEqual({
      id: "apr_prod",
      title: "Deploy to production",
      secondary: "Claude Code · Approval request",
      meta: "5 min ago",
      tags: [
        { status: "danger", word: "Risky" },
        { status: "neutral", word: "Expires in 3 h 20 min" },
      ],
    });
    const normal = approvalRow(approval({ risk: { level: "normal", reasons: [] } }), NOW, relativeAge);
    expect(normal.tags).toEqual([{ status: "neutral", word: "Expires in 3 h 20 min" }]);
    for (const [status, word] of [
      ["approved", "Approved"],
      ["rejected", "Rejected"],
      ["consumed", "Used"],
      ["expired", "Expired"],
    ] as const) {
      const row = approvalRow(approval({ status }), NOW, relativeAge);
      expect(row.status?.word).toBe(word);
      expect(row.tags?.map((t) => t.word)).toEqual(["Risky"]);
    }
  });

  it("mixes both kinds newest first; the kind filter keeps one; expired requests count as done", () => {
    const props = [proposal(), proposal({ proposalId: "prop_done", status: "accepted" })];
    const approvals = [
      approval(),
      approval({ approvalId: "apr_old", createdAt: new Date(NOW - 20 * 60_000).toISOString(), risk: { level: "normal", reasons: [] } }),
      approval({ approvalId: "apr_gone", expiresAt: new Date(NOW - 1).toISOString() }),
      approval({ approvalId: "apr_used", status: "consumed" }),
    ];
    const ids = (show: "pending" | "done", kind: "all" | "suggestions" | "approvals", filter: "all" | "risky" = "all") =>
      inboxEntries(props, approvals, show, filter, kind, NOW).map((e) => e.id);
    expect(ids("pending", "all")).toEqual(["apr_prod", "prop_1", "apr_old"]);
    expect(ids("pending", "suggestions")).toEqual(["prop_1"]);
    expect(ids("pending", "approvals")).toEqual(["apr_prod", "apr_old"]);
    expect(ids("pending", "all", "risky")).toEqual(["apr_prod"]);
    expect(ids("done", "approvals").sort()).toEqual(["apr_gone", "apr_used"]);
    expect(ids("done", "all")).toContain("prop_done");
    expect(findEntry(props, approvals, "apr_used")?.kind).toBe("approval");
    expect(findEntry(props, approvals, "prop_1")?.kind).toBe("proposal");
    expect(findEntry(props, approvals, "nope")).toBeNull();
    // a suggestion's row names its kind too
    expect(entryRow(findEntry(props, approvals, "prop_1")!, null, NOW).secondary).toBe("Claude Code · Suggested change");
  });

  it("the kind is a search param: written, read back, the default omitted and an unknown value dropped", () => {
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
      view: { ...DEFAULT_VIEW, inboxItem: "apr_prod", inboxKind: "approvals" },
    };
    expect(hrefForState(base)).toBe("/p/acme/inbox/apr_prod?kind=approvals");
    expect(hrefForState({ ...base, view: { ...base.view, inboxKind: "all" } })).toBe("/p/acme/inbox/apr_prod");
    expect(viewFromSearch("inbox", { kind: "suggestions" }, DEFAULT_VIEW).inboxKind).toBe("suggestions");
    expect(viewFromSearch("inbox", {}, { ...DEFAULT_VIEW, inboxKind: "approvals" }).inboxKind).toBe("all");
    expect(inboxSearchSchema.parse({ kind: "approvals" }).kind).toBe("approvals");
    expect(inboxSearchSchema.parse({ kind: "all" }).kind).toBeUndefined();
    expect(inboxSearchSchema.parse({ kind: "everything" }).kind).toBeUndefined();
  });
});

describe("the bound plan, from the stored summary only", () => {
  it("a deploy: facts from the summary, its migrations with the SQL as stored, and no resource list it did not record", () => {
    const plan = boundPlanOf(approval());
    expect(plan.facts).toEqual(
      expect.arrayContaining([
        { label: "Environment", value: "Production" },
        { label: "Revision", value: "Revision 42" },
        { label: "Live now", value: "Revision 40" },
        { label: "Plan", value: "update" },
        { label: "Destructive migrations", value: "1, confirmed by the agent" },
        { label: "Build", value: "b".repeat(12) },
      ]),
    );
    expect(plan.creates).toBeNull();
    expect(plan.changes).toBeNull();
    expect(plan.removes).toBeNull();
    expect(plan.sql).toEqual([
      { name: "0003_drop_legacy.sql", sql: "DROP TABLE legacy;", meta: `40 B · sha256 ${"c".repeat(12)}`, destructive: true },
      { name: "0004_add_due.sql", sql: null, meta: `51 B · sha256 ${"d".repeat(12)}`, destructive: false },
    ]);
  });

  it("a revert or import: what its recorded diff creates, changes and removes; it runs no SQL", () => {
    const plan = boundPlanOf(
      approval({
        action: "revert",
        env: null,
        target: "12",
        summary: {
          targetRevision: 12,
          fromRevision: 14,
          diff: {
            identity: null,
            bricks: { added: ["billing"], removed: [], updated: ["core-auth"] },
            entities: { added: [], removed: ["notes"], updated: [] },
            workflows: { added: [], removed: [], updated: ["wf-billing"] },
            secretRefs: { added: [], removed: [], updated: [] },
            integrations: { added: [{ app: "petstore", baseUrl: "https://api.petstore.example" }], removed: [], requiresHumanApproval: true },
            isEmpty: false,
          },
        },
      }),
    );
    expect(plan.creates).toEqual([
      { kind: "Brick", name: "billing" },
      { kind: "Imported API", name: "petstore", detail: "calls https://api.petstore.example" },
    ]);
    expect(plan.changes).toEqual([
      { kind: "Brick", name: "core-auth" },
      { kind: "Workflow", name: "wf-billing" },
    ]);
    expect(plan.removes).toEqual([{ kind: "Data table", name: "notes" }]);
    expect(plan.sql).toEqual([]);
    expect(plan.facts).toContainEqual({ label: "Back to", value: "Revision 12" });
  });

  it("a revert or import: each setting it changes, before and after, and how many are not listed", () => {
    const summary = {
      diff: { bricks: { added: [], removed: [], updated: ["credit-wallet"] } },
      changedSettings: [
        { of: "credit-wallet", setting: "creditsPerUnit", before: "10", after: "1000" },
        { of: "credit-wallet", setting: "note", before: null, after: "" },
      ],
      moreChangedSettings: 3,
    };
    expect(boundPlanOf(approval({ action: "import", env: null, target: "replace", summary })).changes).toEqual([
      { kind: "Brick", name: "credit-wallet" },
      { kind: "Setting", name: "credit-wallet: creditsPerUnit", detail: "10 → 1000" },
      { kind: "Setting", name: "credit-wallet: note", detail: "not set → empty" },
      { kind: "Setting", name: "and 3 more", detail: "too many to list here; ask the agent for a smaller change" },
    ]);
  });

  it("a preview deploy's generated secrets are part of what it creates", () => {
    const plan = boundPlanOf(approval({ env: "preview", summary: { revision: 7, generateSecrets: ["SESSION_KEY"], migrations: [] } }));
    expect(plan.creates).toEqual([{ kind: "Secret", name: "SESSION_KEY", detail: "generated by Studio" }]);
    expect(plan.sql).toEqual([]);
  });
});

describe("the detail", () => {
  it("one sentence, environment, the server's risk and reasons, the countdown, and the bound plan's four sections", () => {
    renderDetail(approval());
    expect(screen.getByTestId("approval-detail-title").textContent).toBe("Deploy to production");
    expect(screen.getByTestId("approval-detail-sentence").textContent).toBe("Claude Code asks to deploy revision 42 to production.");
    expect(screen.getByTestId("approval-fact-env").textContent).toBe("Production");
    expect(screen.getByTestId("approval-fact-risk").textContent).toBe("Risky");
    expect(screen.getByTestId("approval-fact-expiry").textContent).toBe("Expires in 3 h 20 min");
    expect(
      within(screen.getByTestId("approval-detail-risk"))
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual(["Deploys to production", "Runs a migration that can delete the table legacy"]);
    const plan = screen.getByRole("region", { name: "The plan this request is bound to" });
    expect(
      within(plan)
        .getAllByRole("heading")
        .map((h) => h.textContent?.replace(/\d+$/, "")),
    ).toEqual(["Creates", "Changes", "Removes", "SQL"]);
    expect(plan.textContent).toContain("Not recorded with this request.");
    expect(within(plan).getByRole("region", { name: "SQL of 0003_drop_legacy.sql" }).textContent).toContain("DROP TABLE legacy;");
    // review fix 3: the server keeps a migration's fingerprint, not its SQL, and the section says so plainly
    expect(plan.textContent).toContain("The SQL text isn't stored with this request; this is its fingerprint.");
    expect(plan.textContent).toContain(`sha256 ${"d".repeat(12)}`);
    // the build hash is short among the facts and in full under Details
    expect(screen.getByTestId("approval-full-hashes").textContent).toContain("b".repeat(64));
    expect(screen.getByTestId("approval-approve").textContent).toContain("Approve");
    expect(screen.getByRole("region", { name: "Decide on this approval request" }).textContent).toContain("Your agent runs it after you approve.");
  });

  it("approve posts the decision through the approvals hook; the request reads Approved and its actions leave", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => json({ project: "acme", approval: approval({ status: "approved", decidedBy: "usr_1" }) }));
    const { client, rerender } = renderDetail(approval());
    client.setQueryData(["p", "acme", "approvals", "all"], [approval()]);
    fireEvent.click(screen.getByTestId("approval-approve"));
    await waitFor(() => expect(client.getQueryData<ApprovalRequestRecord[]>(["p", "acme", "approvals", "all"])?.[0]?.status).toBe("approved"));
    expect(String(fetchMock.mock.calls[0]![0])).toBe("/api/projects/acme/approvals/apr_prod/approve");
    // one decision, no list request of its own (the decision's inbox frame reloads, story 8.3)
    expect(fetchMock).toHaveBeenCalledTimes(1);
    rerender(<ApprovalDetail project="acme" approval={approval({ status: "approved" })} now={NOW} />);
    expect(screen.getByTestId("approval-detail").getAttribute("data-status")).toBe("approved");
    expect(screen.getByTestId("approval-detail-outcome").textContent).toBe("Approved");
    expect(screen.queryByTestId("approval-approve")).toBeNull();
    expect(screen.getByTestId("approval-detail-announcement").textContent).toBe("Approved. Your agent can run it now.");
  });

  it("reject posts to reject; a refusal shows the copy's sentence with the code only in Details, and the request stays", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (_input, init) =>
        init?.method === "POST" ? json({ error: { code: "APPROVAL_STALE", message: "The blueprint moved on." } }, 409) : json({ approvals: [] }),
      );
    renderDetail(approval());
    fireEvent.click(screen.getByTestId("approval-reject"));
    const error = await screen.findByTestId("approval-detail-error");
    expect(String(fetchMock.mock.calls[0]![0])).toBe("/api/projects/acme/approvals/apr_prod/reject");
    const shown = error.cloneNode(true) as HTMLElement;
    shown.querySelector("details")?.remove();
    expect(shown.textContent).toContain("The project changed since this request was made. Ask the agent to request it again.");
    expect(shown.textContent).not.toContain("APPROVAL_STALE");
    expect(error.querySelector("details code")?.textContent).toBe("APPROVAL_STALE: The blueprint moved on.");
    expect(screen.getByTestId("approval-detail").getAttribute("data-status")).toBe("pending");
  });

  it("at zero the request reads Expired and its actions are disabled with the reason", () => {
    const a = approval();
    const { rerender } = renderDetail(a);
    rerender(<ApprovalDetail project="acme" approval={a} now={Date.parse(a.expiresAt)} />);
    expect(screen.getByTestId("approval-detail").getAttribute("data-status")).toBe("expired");
    expect(screen.getByTestId("approval-fact-expiry").textContent).toBe("Expired");
    expect(screen.getByTestId("approval-detail-outcome").textContent).toBe("Expired");
    const approve = screen.getByTestId("approval-approve");
    expect(approve.getAttribute("aria-disabled")).toBe("true");
    const status = screen.getByRole("region", { name: "Decide on this approval request" }).querySelector("[data-slot=action-bar-status]")!;
    expect(status.textContent).toBe("This request expired. Ask the agent to request it again.");
    expect(approve.getAttribute("aria-describedby")?.split(" ")).toContain(status.id);
    expect(screen.getByTestId("approval-detail-announcement").textContent).toBe("Expired. Ask the agent to request it again.");
  });

  it("a viewer sees Approve and Reject disabled with the role helper's reason in the bar", () => {
    setRole("viewer");
    renderDetail(approval());
    const bar = screen.getByRole("region", { name: "Decide on this approval request" });
    const status = bar.querySelector("[data-slot=action-bar-status]")!;
    expect(status.textContent).toBe("Viewers can't approve or reject approval requests. Ask an owner, admin or builder.");
    for (const id of ["approval-approve", "approval-reject"]) {
      const button = screen.getByTestId(id);
      expect(button.getAttribute("aria-disabled")).toBe("true");
      expect(button.getAttribute("aria-describedby")?.split(" ")).toContain(status.id);
    }
  });

  it("review fix 8: an approved request not used by its expiry reads Expired, with its actions disabled", () => {
    const a = approval({ status: "approved", decidedBy: "usr_1" });
    renderDetail(a, Date.parse(a.expiresAt) + 1);
    expect(screen.getByTestId("approval-detail").getAttribute("data-status")).toBe("expired");
    expect(screen.getByTestId("approval-detail-outcome").textContent).toBe("Expired");
    expect(screen.getByTestId("approval-approve").getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByTestId("approval-reject").getAttribute("aria-disabled")).toBe("true");
  });

  it("review fix 4: a rollback names the deployments it moves between with their code and build; long hashes in full under Details", () => {
    const rollback = approval({
      action: "rollback",
      env: "preview",
      summary: {
        rollback: { kind: "code" },
        targetDeploymentId: "dep_r6",
        from: { deploymentId: "dep_r8", codeHash: "1".repeat(64), buildHash: "2".repeat(64) },
        to: { deploymentId: "dep_r6", codeHash: "3".repeat(64), buildHash: "4".repeat(64) },
      },
    });
    const facts = boundPlanOf(rollback).facts;
    expect(facts).toEqual(
      expect.arrayContaining([
        { label: "Live deployment", value: "dep_r8" },
        { label: "Live code", value: "1".repeat(12) },
        { label: "Live build", value: "2".repeat(12) },
        { label: "Goes back to deployment", value: "dep_r6" },
        { label: "Code it goes back to", value: "3".repeat(12) },
        { label: "Build it goes back to", value: "4".repeat(12) },
      ]),
    );
    expect(fullHashesOf(rollback).map((h) => h.value)).toEqual(["1", "2", "3", "4"].map((c) => c.repeat(64)));
    renderDetail(rollback);
    const details = screen.getByTestId("approval-full-hashes");
    expect(details.textContent).toContain("Code it goes back to");
    expect(details.textContent).toContain("3".repeat(64));
  });

  it("review fix 4: a move to your own Cloudflare account names the account and the token by name, never a secret", () => {
    const byoc = (token: string) =>
      boundPlanOf(
        approval({
          action: "promote_to_byoc",
          env: "preview",
          target: "acc_123",
          summary: { accountId: "acc_123", accountName: "Acme Cloud", token, buildHash: "e".repeat(64), deployProduction: false },
        }),
      ).facts ?? [];
    expect(byoc("ref:tok_saved_1")).toEqual(
      expect.arrayContaining([
        { label: "Cloudflare account", value: "Acme Cloud (acc_123)" },
        { label: "Cloudflare token", value: "Saved token tok_saved_1" },
      ]),
    );
    expect(byoc("inline token (sha256 bound)")).toContainEqual({ label: "Cloudflare token", value: "A token the agent sent (only its fingerprint is kept)" });
    expect(tokenLabel(undefined)).toBeNull();
    expect(tokenLabel("ref:")).toBeNull();
  });

  it("review fix 1: a deploy that changes public page files links to its revision in History; a request with no revision says where the text is not", () => {
    expect(codeReviewTarget(approval())).toEqual({ revision: 42, compare: 40 });
    expect(codeReviewTarget(approval({ action: "import", summary: {} }))).toBeNull();
    expect(codeReviewTarget(approval({ summary: { revision: 5 } }))).toEqual({ revision: 5, compare: null });
    renderDetail(
      approval({ action: "import", env: null, summary: { diff: { assets: { added: [], removed: [], changed: [], requiresHumanApproval: true } } } }),
    );
    expect(screen.getByTestId("approval-code-review").textContent).toContain("Read their code before you approve.");
    expect(screen.getByTestId("approval-code-review-missing").textContent).toBe(
      "The files' text isn't stored with this request. Ask the agent for them before you approve.",
    );
  });

  it("what approving also does: acknowledged majors and a data restore with its loss window", () => {
    renderDetail(
      approval({
        action: "rollback",
        env: "preview",
        summary: {
          rollback: { kind: "code_and_data" },
          dataRestore: { takenAt: new Date(NOW - 2 * HOUR).toISOString(), retentionWarning: "Older snapshots are gone." },
          acknowledgedMajors: [{ acknowledge: "brick-a@2", brick: "brick-a", from: "1.4.0", to: "2.0.0" }],
          timedJobs: [{ id: "cron-alarms/due-schedules", does: "Calls the web addresses of the schedules saved in the app." }],
        },
      }),
      NOW,
    );
    expect(screen.getByRole("group", { name: "Approving also starts these timed jobs of the app." }).textContent).toContain(
      "Calls the web addresses of the schedules saved in the app.",
    );
    expect(screen.getByTestId("approval-acknowledged-majors").textContent).toContain("brick-a: 1.4.0 → 2.0.0 (major)");
    const restore = screen.getByRole("group", { name: "Approving also restores the data to a snapshot" });
    expect(restore.textContent).toContain("Restoring data loses every write made since");
    expect(restore.textContent).toContain("Older snapshots are gone.");
  });
});

describe("the page: approvals in the list, the kind filter, an unknown id", () => {
  // The fixtures expire at NOW + 3h20m; pin the clock so the page tests do not depend on the hour they run.
  beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: NOW }));

  function mockLists(proposals: ProposalRecord[], approvals: ApprovalRequestRecord[]) {
    return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/approvals")) return json({ approvals });
      return json({ proposals });
    });
  }

  it("lists both kinds; the kind radio writes ?kind; an approval id in the path opens the approval's detail", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    const fetchMock = mockLists([proposal()], [approval()]);
    render(<InboxPage project="acme" itemId="apr_prod" show="pending" filter="all" kind="all" />, { wrapper: withClient(newClient()) });
    expect(await screen.findByTestId("approval-detail")).toBeTruthy();
    const list = screen.getByRole("listbox", { name: "Items to review" });
    await waitFor(() => expect(within(list).getAllByRole("option")).toHaveLength(2));
    expect(within(list).getAllByRole("option")[0]!.textContent).toContain("Deploy to production");
    // review fix 10: the pending view reads only the pending listing (the one the sidebar count reads)
    expect(fetchMock.mock.calls.map(([url]) => String(url)).filter((u) => u.includes("/approvals"))).toEqual(["/api/projects/acme/approvals?status=pending"]);
    fireEvent.click(screen.getByRole("radio", { name: "Approvals" }));
    expect(navigateSpy).toHaveBeenCalledWith(expect.objectContaining({ to: "/p/$project/inbox/$itemId", replace: true }));
    const search = navigateSpy.mock.calls.at(-1)![0].search as (prev: Record<string, unknown>) => Record<string, unknown>;
    expect(search({})).toEqual({ kind: "approvals" });
  });

  it("kind=approvals shows only approval requests; an unknown id says it no longer exists", async () => {
    mockLists([proposal()], [approval()]);
    render(<InboxPage project="acme" itemId="apr_missing" show="pending" filter="all" kind="approvals" />, { wrapper: withClient(newClient()) });
    expect(await screen.findByTestId("inbox-missing")).toBeTruthy();
    expect(screen.getByTestId("inbox-missing").textContent).toContain("This item no longer exists.");
    const list = screen.getByRole("listbox", { name: "Items to review" });
    expect(
      within(list)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual([expect.stringContaining("Deploy to production")]);
  });

  it("kind=approvals with nothing waiting teaches what an approval request is", async () => {
    mockLists([proposal()], []);
    render(<InboxPage project="acme" itemId={null} show="pending" filter="all" kind="approvals" />, { wrapper: withClient(newClient()) });
    expect(await screen.findByText(/Approval requests wait here/)).toBeTruthy();
  });

  it("review fix 2: a failed approvals listing says so with Retry; suggestions stay listed; an approval opened by address could not load", async () => {
    let failing = true;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/approvals")) return failing ? json({ error: { code: "INTERNAL", message: "boom" } }, 500) : json({ approvals: [approval()] });
      return json({ proposals: [proposal()] });
    });
    render(<InboxPage project="acme" itemId="apr_prod" show="pending" filter="all" kind="all" />, { wrapper: withClient(newClient()) });
    const error = await screen.findByTestId("inbox-approvals-error");
    expect(error.textContent).toContain("Approval requests couldn't load.");
    expect(error.textContent).toContain("Suggested changes are still listed.");
    expect(within(screen.getByRole("listbox", { name: "Items to review" })).getAllByRole("option")[0]!.textContent).toContain("Add invoices");
    // not "no longer exists": it could not be loaded
    expect(screen.getByTestId("inbox-item-failed").textContent).toContain("This item couldn't load.");
    expect(screen.queryByTestId("inbox-missing")).toBeNull();
    // Retry loads it again, and the request opens
    failing = false;
    fireEvent.click(within(error).getByRole("button", { name: "Retry" }));
    expect(await screen.findByTestId("approval-detail")).toBeTruthy();
    expect(screen.queryByTestId("inbox-approvals-error")).toBeNull();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/approvals")).length).toBe(2);
  });

  it("review fix 2: the sidebar count says when it is partly unknown, instead of dropping the approvals", () => {
    const { container, rerender } = render(<CountBadge count={2} label="to review, some couldn't load" unknown />);
    expect(container.textContent).toBe("2+ to review, some couldn't load");
    rerender(<CountBadge count={0} label="to review, some couldn't load" unknown />);
    expect(container.textContent).toBe("? to review, some couldn't load");
  });

  it("review fix 6: the count uses the Inbox's status now: an expired request leaves it at once", () => {
    const a = approval();
    expect(inboxCount([proposal()], [a], NOW)).toBe(2);
    expect(inboxCount([proposal()], [a], Date.parse(a.expiresAt))).toBe(1);
    expect(inboxCount([], [approval({ status: "approved" })], NOW)).toBe(0);
  });

  it("review fix 9: an item the kind filter would hide widens the filter to All", async () => {
    mockLists([proposal()], [approval()]);
    render(<InboxPage project="acme" itemId="prop_1" show="pending" filter="all" kind="approvals" />, { wrapper: withClient(newClient()) });
    await waitFor(() =>
      expect(navigateSpy).toHaveBeenCalledWith(
        expect.objectContaining({ to: "/p/$project/inbox/$itemId", params: { project: "acme", itemId: "prop_1" }, replace: true }),
      ),
    );
    const search = navigateSpy.mock.calls.at(-1)![0].search as (prev: Record<string, unknown>) => Record<string, unknown>;
    expect(search({ kind: "approvals", show: undefined })).toEqual({ kind: undefined, show: undefined });
  });

  it("review fix 10: Done reads the full listing once; while it is open a frame reloads only it and it writes the pending listing", async () => {
    const urls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/approvals")) {
        urls.push(url);
        const every = [approval(), approval({ approvalId: "apr_done", status: "rejected" })];
        return json({ approvals: url.includes("status=pending") ? every.filter((a) => a.status === "pending") : every });
      }
      return json({ proposals: [] });
    });
    /** The shell's count, reading the pending listing. */
    function Count() {
      const pending = useApprovals("acme", "pending").data ?? [];
      return <span data-testid="count">{pending.length}</span>;
    }
    const client = newClient();
    render(
      <>
        <Count />
        <InboxPage project="acme" itemId={null} show="done" filter="all" kind="all" />
      </>,
      { wrapper: withClient(client) },
    );
    await waitFor(() => expect(within(screen.getByRole("listbox", { name: "Done items" })).getAllByRole("option")).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId("count").textContent).toBe("1"));
    const before = urls.length;
    expect(urls).toContain("/api/projects/acme/approvals");
    // an inbox frame: one GET, of the full listing, and the pending listing is written from it
    act(() => invalidateApprovals(client, "acme"));
    await waitFor(() => expect(urls.length).toBe(before + 1));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(urls.slice(before)).toEqual(["/api/projects/acme/approvals"]);
    expect(client.getQueryData<ApprovalRequestRecord[]>(approvalsListKey("acme", "pending"))?.map((a) => a.approvalId)).toEqual(["apr_prod"]);
  });

  it("review fix 10: a request decided in the pending view stays open from the decision's answer, with no GET of the full listing", async () => {
    const urls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      urls.push(`${init?.method ?? "GET"} ${url}`);
      if (init?.method === "POST") return json({ project: "acme", approval: approval({ status: "approved", decidedBy: "usr_1" }) });
      if (url.includes("/approvals")) return json({ approvals: [approval()] });
      return json({ proposals: [] });
    });
    render(<InboxPage project="acme" itemId="apr_prod" show="pending" filter="all" kind="all" />, { wrapper: withClient(newClient()) });
    fireEvent.click(await screen.findByTestId("approval-approve"));
    await waitFor(() => expect(screen.getByTestId("approval-detail").getAttribute("data-status")).toBe("approved"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(urls.filter((u) => u.includes("/approvals"))).toEqual([
      "GET /api/projects/acme/approvals?status=pending",
      "POST /api/projects/acme/approvals/apr_prod/approve",
    ]);
  });

  it("a request reaching its expiry while open moves to done without a reload", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"], now: NOW });
    const soon = approval({ expiresAt: new Date(NOW + 90_000).toISOString() });
    mockLists([], [soon]);
    render(<InboxPage project="acme" itemId="apr_prod" show="pending" filter="all" kind="all" />, { wrapper: withClient(newClient()) });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(screen.getByTestId("approval-fact-expiry").textContent).toBe("Expires in 2 min");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(91_000);
    });
    expect(screen.getByTestId("approval-detail").getAttribute("data-status")).toBe("expired");
    expect(screen.getByRole("tab", { name: /To review/ }).textContent).toContain("0");
  });
});
