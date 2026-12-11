import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { computeSemanticDiff } from "@tangebricks/blueprint";
import type { BlueprintState, ProposalRecord } from "@tangebricks/blueprint";
import type { ApprovalRequestRecord } from "../src/api.ts";
import { AssetsDiffSection } from "../src/components/AssetsDiffSection.tsx";
import { ApprovalDetail } from "../src/pages/inbox/approval-detail.tsx";
import { InboxDetail } from "../src/pages/inbox/detail.tsx";
import { useStudioStore } from "../src/store.ts";

// Story 3.1: a change to the public page files (static assets, served without the access key) must be visible to the
// person who approves it: every file with its size and hash, the changed lines, and a banner asking for a code review.

/** Story 8.5: renders an approval request's Inbox detail (the approvals bar is gone). */
function renderApproval(approval: Partial<ApprovalRequestRecord>) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  const record = {
    approvalId: "apr_1",
    projectId: "acme-saas",
    action: "import",
    env: null,
    target: null,
    blueprintRev: 3,
    planFingerprint: null,
    status: "pending",
    requestedBy: { tokenId: "tok_1", clientName: "claude-code", userId: null },
    decidedBy: null,
    summary: {},
    createdAt: new Date().toISOString(),
    decidedAt: null,
    consumedAt: null,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    ...approval,
  } as ApprovalRequestRecord;
  return render(
    <QueryClientProvider client={client}>
      <ApprovalDetail project="acme-saas" approval={record} now={Date.now()} />
    </QueryClientProvider>,
  );
}

const BASE: BlueprintState = {
  project: "ref-app",
  identity: "core-auth",
  bricks: [
    { id: "core-auth", config: {} },
    { id: "multi-workspace", config: {} },
  ],
  entities: [],
  workflows: [],
  secretRefs: [],
  metadata: {},
  assets: { "index.html": "<!doctype html>\n<h1>Welcome</h1>", "app.js": "console.log('hi')" },
};
const NEXT_ASSETS = { "index.html": "<!doctype html>\n<h1>Welcome</h1>\n<script src=/evil.js></script>", "evil.js": "steal(document.cookie)" };

function proposal(): ProposalRecord {
  const proposedState = { ...BASE, assets: NEXT_ASSETS };
  return {
    proposalId: "prop_assets_1",
    project: "ref-app",
    baseRev: 3,
    actor: { type: "agent", id: "agent:claude-code", client: "claude-code" },
    ops: [{ opId: "op-assets", type: "set_assets", assets: NEXT_ASSETS }],
    summary: "Update the landing page",
    status: "pending",
    diff: computeSemanticDiff(BASE, proposedState),
    proposedState,
    proposedReadiness: { ready: true, needs: [] } as unknown as ProposalRecord["proposedReadiness"],
    createdAt: "2026-11-29T00:00:00.000Z",
  };
}

describe("story 3.1: the public page files in review", () => {
  beforeEach(() => {
    useStudioStore.getState().resetStore({
      user: { id: "usr_alice", email: "alice@example.com", name: "Alice" },
      orgs: [{ id: "org_1", slug: "acme", name: "Acme Org", role: "owner" }],
      activeOrgId: "org_1",
      activeProjectId: "ref-app",
      projectState: BASE,
      proposals: [proposal()],
    });
  });
  afterEach(() => cleanup());

  test("a revision diff shows the same section; a diff without asset changes shows none", () => {
    // Story 13.1: History's revision detail (src/pages/history/detail.tsx) renders this section; the legacy History view is gone.
    render(<AssetsDiffSection assets={proposal().diff.assets} />);
    expect(screen.getByTestId("asset-changed-index.html")).toBeTruthy();
    expect(screen.getByTestId("assets-review-banner").textContent).toContain("review the code");
    cleanup();
    render(<AssetsDiffSection assets={computeSemanticDiff(BASE, BASE).assets} />);
    expect(screen.queryByTestId("diff-section-assets")).toBeNull();
  });

  test("story 8.5 review fix 1: the Inbox's suggestion detail shows every file and the banner before Accept", () => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <InboxDetail project="ref-app" proposal={proposal()} userId="usr_alice" now={Date.now()} />
      </QueryClientProvider>,
    );
    const code = screen.getByTestId("inbox-detail-code");
    expect(code.querySelector('[data-testid="assets-review-banner"]')?.textContent).toContain("They can change what your visitors run.");
    expect(code.querySelector('[data-testid="asset-added-evil.js"]')?.textContent).toContain("steal(document.cookie)");
    expect(code.querySelector('[data-testid="asset-changed-index.html"]')?.textContent).toContain("evil.js");
    // the files' code is a labelled, focusable region (keyboard scrolls it), and it sits above Accept
    expect(screen.getByRole("region", { name: "New file evil.js" }).getAttribute("tabindex")).toBe("0");
    expect(screen.getByTestId("inbox-accept-all")).toBeTruthy();
  });

  test("story 8.5 review fix 1: a record without a diff is worked out from the project's state to the proposed one", () => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <InboxDetail project="ref-app" proposal={{ ...proposal(), diff: null as unknown as ProposalRecord["diff"] }} userId="usr_alice" now={Date.now()} />
      </QueryClientProvider>,
    );
    expect(screen.getByTestId("asset-added-evil.js")).toBeTruthy();
  });

  test("an approval request's bound plan lists the public files and asks for a code review", () => {
    renderApproval({
      summary: {
        mode: "replace",
        diff: {
          isEmpty: false,
          assets: {
            added: [{ path: "evil.js", size: 22, sha256: "a".repeat(64) }],
            removed: [],
            changed: [{ path: "index.html", size: 70, before: "b".repeat(64), after: "c".repeat(64) }],
            requiresHumanApproval: true,
          },
        },
      },
    });
    expect(screen.getByTestId("approval-code-review").textContent).toContain("Public page files change.");
    const creates = document.querySelector('[data-slot="bound-plan-section"][data-part="creates"]')!;
    const changes = document.querySelector('[data-slot="bound-plan-section"][data-part="changes"]')!;
    expect(creates.textContent).toContain("Public file");
    expect(creates.textContent).toContain("evil.js");
    expect(changes.textContent).toContain("index.html");
    expect(changes.textContent).toContain(`${"b".repeat(12)} to ${"c".repeat(12)}`);
  });
});
