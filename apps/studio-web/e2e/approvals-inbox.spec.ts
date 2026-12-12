// Story 8.5: approval requests in Inbox, and the old review surfaces gone. Against the local server, end to end: an
// agent's revert is refused with APPROVAL_REQUIRED twice (two target revisions, two requests); both arrive in the open Inbox;
// a viewer sees Approve and Reject disabled with the reason; Alice approves one and rejects the other, each decision
// costing exactly one approvals GET, caused by its inbox frame; Done lists them as Approved and Rejected, and a request
// past its expiry as Expired with its actions disabled; the Kind filter is in the URL (a reload keeps it, an unknown
// value is corrected, and an item it would hide widens it to All). A suggested change to the public page files shows
// every file and the code-review banner in its Inbox detail before Accept (story 3.1, review fix 1). No Right Dock
// ledger tab, approvals bar or proposal review bar anywhere. Axe and the tells run on the page.
//
// Only the expired request is added to the full listing by the test: the local server cannot make a request expire on
// demand. Every decision goes to the server.
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { e2eOwnerApi, e2eProjectToken } from "./project-token.ts";
import { countTells, measureTells } from "./tells.ts";

const API = "http://127.0.0.1:8787";
const PROJECT = `approvals-inbox-${Date.now().toString(36)}`;
const VIEW = '[data-testid="view-inbox"]';
const EXPIRED_ID = "apr_e2e_8_5_expired";

const path = (page: Page) => new URL(page.url()).pathname;
const param = (page: Page, key: string) => new URL(page.url()).searchParams.get(key);
const rows = (page: Page) => page.locator(VIEW).getByRole("option");
const detail = (page: Page) => page.getByTestId("approval-detail");

async function signIn(page: Page, url: string, who: { email: string; password: string } = { email: "alice@example.com", password: "password12345" }) {
  await page.goto(url);
  await expect(page).toHaveURL(/\/sign-in\?redirect=/);
  await page.getByTestId("auth-email-input").fill(who.email);
  await page.getByTestId("auth-password-input").fill(who.password);
  await page.getByTestId("auth-submit-button").click();
  await expect(page.getByTestId("studio-shell")).toBeVisible({ timeout: 15_000 });
}

/** The full listing (every status) gets one more request, past its expiry; the pending listing is left as it is. */
async function addExpiredRequest(page: Page) {
  await page.route(new RegExp(`/api/projects/${PROJECT}/approvals(\\?.*)?$`), async (route) => {
    const req = route.request();
    if (req.method() !== "GET" || new URL(req.url()).searchParams.has("status")) return route.continue();
    const res = await route.fetch();
    const body = (await res.json()) as { approvals: Array<Record<string, unknown>> };
    const now = Date.now();
    body.approvals.push({
      approvalId: EXPIRED_ID,
      orgId: "org",
      projectId: PROJECT,
      action: "deploy",
      env: "preview",
      target: null,
      blueprintRev: 1,
      planFingerprint: "f".repeat(64),
      status: "expired",
      requestedBy: { tokenId: "mcp_old", clientName: "Claude Desktop", userId: null },
      decidedBy: null,
      summary: { planAction: "create", revision: 1, deployedRev: null },
      createdAt: new Date(now - 30 * 3_600_000).toISOString(),
      decidedAt: null,
      consumedAt: null,
      expiresAt: new Date(now - 6 * 3_600_000).toISOString(),
      risk: { level: "normal", reasons: [] },
    });
    return route.fulfill({ response: res, json: body });
  });
}

async function expectAxeClean(page: Page) {
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  const axe = await new AxeBuilder({ page }).include(VIEW).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
}

async function expectNoTells(page: Page) {
  const findings = await measureTells(page, VIEW);
  expect(countTells(findings), findings.map((f) => `${f.tell} ${f.signature} "${f.sample}"`).join("\n")).toEqual({});
}

/** None of the review surfaces story 8.5 removed is on the page. */
async function expectNoOldSurfaces(page: Page) {
  for (const id of ["right-dock-tab-ledger", "right-dock-ledger-panel", "pending-approvals", "proposal-review-bar", "pending-proposals-banner"]) {
    await expect(page.getByTestId(id)).toHaveCount(0);
  }
}

test.describe("Story 8.5: approval requests in Inbox", () => {
  test("an agent's requests are approved and rejected in Inbox (one GET each), an expired one is Expired, the Kind filter is in the URL, and public files are reviewed before Accept", async ({
    page,
    browser,
    request,
  }) => {
    test.setTimeout(180_000);
    // The project (in Acme), its agent token and a base blueprint. (No Cloudflare token: a revert needs none, and an
    // org-wide token would change what other specs' Deploy button opens.)
    const token = await e2eProjectToken(PROJECT);
    const seeded = await e2eOwnerApi(`/api/projects/${PROJECT}/ops`, {
      summary: "Base blueprint",
      ops: [
        { opId: "ai-ws", type: "enable_brick", brickId: "multi-workspace", config: {} },
        { opId: "ai-ent", type: "enable_brick", brickId: "dynamic-entities", config: {} },
        { opId: "ai-inv", type: "add_entity", entity: { name: "invoices", workspaceScoped: true, fields: [{ name: "title", type: "text", required: true }] } },
      ],
    });
    expect(seeded.status).toBe(200);
    const mcp = async (name: string, args: Record<string, unknown>) => {
      const res = await request.post(`${API}/mcp`, {
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        data: { jsonrpc: "2.0", id: Date.now(), method: "tools/call", params: { name, arguments: { project: PROJECT, ...args } } },
      });
      expect(res.status()).toBe(200);
      const rpc = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
      return { isError: rpc.result.isError === true, json: JSON.parse(rpc.result.content[0]!.text) as Record<string, any> };
    };

    // Every approvals listing Studio asks for, and every inbox frame it receives, with their times.
    const reads: Array<{ at: number; url: string }> = [];
    page.on("request", (req) => {
      const url = new URL(req.url());
      if (req.method() === "GET" && /\/api\/projects\/[^/]+\/approvals$/.test(url.pathname)) reads.push({ at: Date.now(), url: url.pathname + url.search });
    });
    const frames: Array<{ id: string; event: string; at: number }> = [];
    page.on("websocket", (ws) => {
      if (!ws.url().includes(`/api/projects/${PROJECT}/ws`)) return;
      ws.on("framereceived", ({ payload }) => {
        try {
          const frame = JSON.parse(String(payload)) as { type?: string; id?: string; event?: string };
          if (frame.type === "inbox" && !frames.some((f) => f.id === frame.id && f.event === frame.event)) {
            frames.push({ id: String(frame.id), event: String(frame.event), at: Date.now() });
          }
        } catch {
          // not JSON
        }
      });
    });

    await addExpiredRequest(page);
    await signIn(page, `/p/${PROJECT}/inbox`);
    await expect(page.locator(VIEW)).toBeVisible({ timeout: 15_000 });

    // A suggested change to the public page files: every file and the code-review banner show before Accept.
    const suggested = await mcp("apply_ops", {
      ops: [
        {
          opId: "ai-assets",
          type: "set_assets",
          assets: { "index.html": '<!doctype html>\n<title>Acme</title>\n<script src="app.js"></script>\n', "app.js": "document.title = 'Acme ready';\n" },
        },
      ],
    });
    expect(suggested.isError, JSON.stringify(suggested.json)).toBe(false);
    const suggestionId = suggested.json.proposalId as string;
    // (a suggestion arriving live is inbox.spec.ts's; here the page is opened once it exists)
    await page.goto(`/p/${PROJECT}/inbox`);
    const suggestion = rows(page).filter({ hasText: "Suggested change" });
    await expect(suggestion).toHaveCount(1, { timeout: 15_000 });
    await suggestion.click();
    await expect(page.getByTestId("inbox-detail")).toHaveAttribute("data-proposal-id", suggestionId);
    const code = page.getByTestId("inbox-detail-code");
    await expect(code.getByTestId("assets-review-banner")).toContainText("Public page files change: review the code.");
    await expect(code.getByTestId("asset-added-app.js")).toContainText("document.title = 'Acme ready';");
    await expect(code.getByRole("region", { name: "New file app.js" })).toBeVisible();
    await expect(page.getByTestId("inbox-accept-all")).toBeVisible();
    await expectAxeClean(page);
    await expectNoTells(page);
    await page.getByTestId("inbox-reject").click();
    await expect(page.getByTestId("inbox-detail")).toHaveAttribute("data-status", "rejected", { timeout: 10_000 });

    // Two more revisions, then the agent asks to revert to each of the two before: two requests, each refused with
    // APPROVAL_REQUIRED (AD-V8: an agent's revert needs a person's approval).
    const base = Number(seeded.body.revision);
    for (const name of ["notes", "tags"]) {
      const changed = await e2eOwnerApi(`/api/projects/${PROJECT}/ops`, {
        summary: `Add ${name}`,
        ops: [{ opId: `ai-${name}`, type: "add_entity", entity: { name, workspaceScoped: true, fields: [{ name: "body", type: "text", required: true }] } }],
      });
      expect(changed.status).toBe(200);
    }
    const first = await mcp("revert_to_revision", { targetRevision: base });
    expect(first.json.error?.code, JSON.stringify(first.json)).toBe("APPROVAL_REQUIRED");
    const approveId = first.json.error.approvalId as string;
    const second = await mcp("revert_to_revision", { targetRevision: base + 1 });
    expect(second.json.error?.code, JSON.stringify(second.json)).toBe("APPROVAL_REQUIRED");
    const rejectId = second.json.error.approvalId as string;
    expect(rejectId).not.toBe(approveId);

    // Both arrive in the open Inbox (by their frames), with the agent and the kind, and the sidebar counts them.
    await page.goto(`/p/${PROJECT}/inbox`);
    const requests = rows(page).filter({ hasText: "Approval request" });
    await expect(requests).toHaveCount(2, { timeout: 15_000 });
    await expect(requests.first()).toContainText(`Revert to revision ${base + 1}`);
    await expect(requests.nth(1)).toContainText(`Revert to revision ${base}`);
    await expect(requests.first()).toContainText("Claude Desktop · Approval request");
    await expect(requests.first()).toContainText(/Expires in \d+ (h|min)/);
    await expect(page.getByTestId("sidebar-item-inbox")).toHaveAccessibleName("Inbox 2 to review");
    await expectNoOldSurfaces(page);
    await expectAxeClean(page);
    await expectNoTells(page);

    // A viewer sees Approve and Reject disabled, with the role helper's reason.
    const viewerContext = await browser.newContext({ baseURL: "http://127.0.0.1:4173", extraHTTPHeaders: { origin: "http://127.0.0.1:4173" } });
    const viewer = await viewerContext.newPage();
    await signIn(viewer, `/p/${PROJECT}/inbox/${rejectId}`, { email: "viewer@example.com", password: "viewerpass123" });
    await expect(detail(viewer)).toHaveAttribute("data-approval-id", rejectId, { timeout: 15_000 });
    await expect(viewer.getByTestId("approval-approve")).toHaveAttribute("aria-disabled", "true");
    await expect(viewer.getByTestId("approval-reject")).toHaveAttribute("aria-disabled", "true");
    await expect(viewer.getByRole("region", { name: "Decide on this approval request" })).toContainText("Viewers can't approve or reject approval requests.");
    await expectNoOldSurfaces(viewer);
    await expectAxeClean(viewer);
    await expectNoTells(viewer);
    await viewerContext.close();

    /** Decides the open request and checks the decision cost exactly one approvals GET, after its `decided` frame. */
    const decide = async (id: string, action: "approve" | "reject", status: "approved" | "rejected") => {
      await page.goto(`/p/${PROJECT}/inbox/${id}`);
      await expect(detail(page)).toHaveAttribute("data-approval-id", id, { timeout: 15_000 });
      await expect(detail(page)).toHaveAttribute("data-status", "pending");
      await expect(detail(page).getByRole("region", { name: "The plan this request is bound to" })).toBeVisible();
      // let the page's own loading settle before counting
      await page.waitForTimeout(1_500);
      const clickedAt = Date.now();
      await page.getByTestId(`approval-${action}`).click();
      await expect(detail(page)).toHaveAttribute("data-status", status, { timeout: 10_000 });
      await expect.poll(() => frames.find((f) => f.id === id && f.event === "decided")).toBeTruthy();
      await page.waitForTimeout(3_000);
      const after = reads.filter((r) => r.at >= clickedAt);
      expect(after.map((r) => r.url)).toEqual([`/api/projects/${PROJECT}/approvals?status=pending`]);
      expect(after[0]!.at).toBeGreaterThanOrEqual(frames.find((f) => f.id === id && f.event === "decided")!.at);
    };
    await decide(approveId, "approve", "approved");
    await expect(page.getByTestId("approval-detail-outcome")).toContainText("Approved");
    await expect(page.getByTestId("approval-approve")).toHaveCount(0);
    await decide(rejectId, "reject", "rejected");
    await expect(page.getByTestId("approval-detail-outcome")).toContainText("Rejected");
    await expect(rows(page).filter({ hasText: "Approval request" })).toHaveCount(0);

    // Done: Approved, Rejected, and the request past its expiry as Expired, with its actions disabled and the reason.
    await page.goto(`/p/${PROJECT}/inbox?show=done`);
    const done = rows(page).filter({ hasText: "Approval request" });
    await expect(done).toHaveCount(3, { timeout: 15_000 });
    await expect(done.filter({ hasText: "Approved" })).toHaveCount(1);
    await expect(done.filter({ hasText: "Rejected" })).toHaveCount(1);
    await done.filter({ hasText: "Expired" }).click();
    await expect.poll(() => path(page)).toBe(`/p/${PROJECT}/inbox/${EXPIRED_ID}`);
    await expect(detail(page)).toHaveAttribute("data-status", "expired");
    await expect(page.getByTestId("approval-approve")).toHaveAttribute("aria-disabled", "true");
    await expect(page.getByTestId("approval-reject")).toHaveAttribute("aria-disabled", "true");
    await expect(page.getByRole("region", { name: "Decide on this approval request" })).toContainText(
      "This request expired. Ask the agent to request it again.",
    );
    await expectAxeClean(page);
    await expectNoTells(page);

    // The Kind filter is in the URL: approvals only, kept on reload; an unknown value is corrected.
    await page.goto(`/p/${PROJECT}/inbox?show=done`);
    await page.locator(VIEW).getByRole("radio", { name: "Approvals" }).click();
    await expect.poll(() => param(page, "kind")).toBe("approvals");
    await expect(rows(page)).toHaveCount(3);
    await page.reload();
    await expect(page.locator(VIEW)).toHaveAttribute("data-kind", "approvals", { timeout: 15_000 });
    await expect(page.locator(VIEW).getByRole("radio", { name: "Approvals" })).toBeChecked();
    await expect(rows(page)).toHaveCount(3);
    await page.locator(VIEW).getByRole("radio", { name: "Suggestions" }).click();
    await expect.poll(() => param(page, "kind")).toBe("suggestions");
    await expect(rows(page)).toHaveCount(1);
    await page.goto(`/p/${PROJECT}/inbox?kind=everything`);
    await expect(page.locator(VIEW)).toHaveAttribute("data-kind", "all", { timeout: 15_000 });
    await expect.poll(() => param(page, "kind")).toBeNull();
    // an item the filter would hide widens it to All, so the selection is never hidden
    await page.goto(`/p/${PROJECT}/inbox/${suggestionId}?kind=approvals`);
    await expect(page.getByTestId("inbox-detail")).toHaveAttribute("data-proposal-id", suggestionId, { timeout: 15_000 });
    await expect.poll(() => param(page, "kind")).toBeNull();
    await expect(page.locator(VIEW)).toHaveAttribute("data-kind", "all");
    await expectNoOldSurfaces(page);
  });
});
