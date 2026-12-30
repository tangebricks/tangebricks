import { API } from "./addresses.ts";
import { expect, studioTest } from "./studio-test.ts";
import { e2eOwnerApi, e2eProjectToken } from "./project-token.ts";
import { pickProject } from "./shell-helpers.ts";
import { holdAcmeCloudflareTokens, releaseAcmeCloudflareTokens } from "./acme-cloudflare-tokens.ts";

const test = studioTest();

// AD-V8 / R56 ("done when"): an MCP edit becomes a proposal that a person reviews and accepts in Studio before the
// blueprint changes; an MCP deploy is refused with APPROVAL_REQUIRED until a person approves it in Studio; the retry with
// the approval id deploys once, and reusing the approval is refused.
// Story 8.3 (AD-8): the approval reaches the open tab as an `inbox` frame on the project socket; the network log shows no
// approvals polling (the old bar asked every 2 s).
// Story 8.5: both are reviewed in Inbox (the proposal review bar and the approvals bar are gone).
// (Named to run after the specs that count Acme's projects: it adds a project.)
const PROJECT = "approvals-e2e";
const CF_TOKEN = "cf_scoped_valid_token_e2e_approvals_7731";

test.describe("AD-V8: agent proposals and approvals for destructive actions", () => {
  // Acme's deploy tokens are shared: each test revokes what it saved (see acme-cloudflare-tokens.ts).
  test.afterEach(releaseAcmeCloudflareTokens);

  test("an MCP edit is reviewed and accepted in Studio; an MCP deploy needs an approval, which is single-use", async ({ page, request }) => {
    // The project (in Acme), Alice's agent token for it, a connected (fake) Cloudflare target, and a base blueprint. The
    // Cloudflare token is revoked when the test ends, before another spec may expect none.
    await holdAcmeCloudflareTokens();
    const token = await e2eProjectToken(PROJECT);
    const orgs = (await e2eOwnerApi("/api/orgs")).body.orgs as Array<{ id: string; slug?: string }>;
    const acme = orgs.find((o) => o.slug === "acme") ?? orgs[0]!;
    const connected = await e2eOwnerApi(`/api/orgs/${encodeURIComponent(acme.id)}/cloudflare-tokens/verify-and-save`, {
      token: CF_TOKEN,
      projectId: PROJECT,
    });
    expect([200, 201]).toContain(connected.status);
    const seeded = await e2eOwnerApi(`/api/projects/${PROJECT}/ops`, {
      summary: "Base blueprint",
      ops: [
        { opId: "ap-ws", type: "enable_brick", brickId: "multi-workspace", config: {} },
        { opId: "ap-ent", type: "enable_brick", brickId: "dynamic-entities", config: {} },
        {
          opId: "ap-inv",
          type: "add_entity",
          entity: { name: "invoices", workspaceScoped: true, fields: [{ name: "title", type: "text", required: true }] },
        },
      ],
    });
    expect(seeded.status).toBe(200);
    const baseRevision = Number(seeded.body.revision);

    const mcp = async (name: string, args: Record<string, unknown>) => {
      const res = await request.post(`${API}/mcp`, {
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        data: { jsonrpc: "2.0", id: Date.now(), method: "tools/call", params: { name, arguments: { project: PROJECT, ...args } } },
      });
      expect(res.status()).toBe(200);
      const rpc = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
      return { isError: rpc.result.isError === true, json: JSON.parse(rpc.result.content[0]!.text) as Record<string, any> };
    };

    // Story 8.3: every request Studio makes for the approvals list, with its time.
    const approvalReads: number[] = [];
    page.on("request", (req) => {
      if (req.method() === "GET" && /\/api\/projects\/[^/]+\/approvals(\?|$)/.test(new URL(req.url()).pathname + new URL(req.url()).search)) {
        approvalReads.push(Date.now());
      }
    });
    const inboxFrames: Array<Record<string, unknown>> = [];
    const frameReceivedAt = new Map<string, number>();
    page.on("websocket", (ws) => {
      if (!ws.url().includes(`/api/projects/${PROJECT}/ws`)) return;
      ws.on("framereceived", ({ payload }) => {
        try {
          const frame = JSON.parse(String(payload)) as Record<string, unknown>;
          // one entry per event, even if a reconnect left two sockets open for a moment
          const seen = inboxFrames.some((f) => f.id === frame.id && f.event === frame.event && f.at === frame.at);
          if (frame.type === "inbox" && !seen) {
            inboxFrames.push(frame);
            frameReceivedAt.set(`${String(frame.id)}:${String(frame.event)}`, Date.now());
          }
        } catch {
          // not JSON
        }
      });
    });
    // Alice opens the project in Studio.
    await page.goto(`/?project=${PROJECT}`);
    await page.getByTestId("auth-email-input").fill("alice@example.com");
    await page.getByTestId("auth-password-input").fill("password12345");
    await page.getByTestId("auth-submit-button").click();
    await expect(page.getByTestId("studio-shell")).toBeVisible();
    await pickProject(page, PROJECT);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${baseRevision}`);
    // Alice keeps the Inbox open (story 8.5: suggestions and approval requests are reviewed there).
    await page.getByTestId("sidebar-item-inbox").click();
    await expect(page.getByTestId("view-inbox")).toBeVisible();
    const rows = page.getByTestId("view-inbox").getByRole("option");

    // 1. The agent edits without a mode: a pending proposal; the live blueprint does not change.
    const proposed = await mcp("apply_ops", {
      ops: [
        {
          opId: "ap-notes",
          type: "add_entity",
          entity: { name: "notes", workspaceScoped: true, fields: [{ name: "body", type: "text", required: true }] },
        },
      ],
    });
    expect(proposed.isError).toBe(false);
    expect(proposed.json.status).toBe("pending");
    const suggestion = rows.filter({ hasText: "Suggested change" });
    await expect(suggestion).toHaveCount(1, { timeout: 5_000 });
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${baseRevision}`);

    // 2. Alice reviews the diff in Inbox and accepts (merges) it: the blueprint now has the change.
    await suggestion.click();
    await expect(page.getByTestId("inbox-detail")).toHaveAttribute("data-proposal-id", proposed.json.proposalId as string);
    await page.getByTestId("inbox-accept-all").click();
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${baseRevision + 1}`, { timeout: 5_000 });
    await expect
      .poll(() => inboxFrames.filter((f) => f.kind === "proposal" && f.id === proposed.json.proposalId).map((f) => f.event))
      .toEqual(["created", "decided"]);
    const state = await e2eOwnerApi(`/api/projects/${PROJECT}`);
    expect(((state.body.state as { entities: Array<{ name: string }> }).entities ?? []).map((e) => e.name)).toContain("notes");

    // 3. The agent deploys: refused with APPROVAL_REQUIRED and remediation; nothing is deployed.
    const requestedAt = Date.now();
    const refused = await mcp("deploy_apply", { env: "preview" });
    expect(refused.isError).toBe(true);
    expect(refused.json.error.code).toBe("APPROVAL_REQUIRED");
    expect(refused.json.error.remediation).toMatch(/retry .* approvalId/);
    const approvalId = refused.json.error.approvalId as string;
    const before = await e2eOwnerApi(`/api/projects/${PROJECT}/environments`);
    const previewBefore = ((before.body.environments as Array<{ envName: string; deployedRev: number | null }>) ?? []).find((e) => e.envName === "preview");
    expect(previewBefore?.deployedRev ?? null).toBeNull();

    // 4. Alice approves the request in Studio: it arrives in the open Inbox, and she opens it.
    const card = rows.filter({ hasText: "Approval request" });
    await expect(card).toHaveCount(1, { timeout: 5_000 });
    const cardShownAt = Date.now();
    await expect(card).toContainText("Deploy to preview");
    await expect(card).toContainText("Claude Desktop");
    // It arrived as an inbox frame (ids, event, plain title and risk only), and nothing polls: over 5 s with the
    // Inbox open, Studio does not ask for the list again (the old bar would have asked twice).
    await expect
      .poll(() => inboxFrames.find((f) => f.kind === "approval" && f.id === approvalId))
      .toMatchObject({
        event: "created",
        title: "Deploy to preview",
        risk: "normal",
      });
    expect(Object.keys(inboxFrames.find((f) => f.id === approvalId)!).sort()).toEqual(["at", "event", "id", "kind", "project", "risk", "title", "type"]);
    // Review fix 6: the card came by the frame: between the agent's request and the card, Studio asked for the approvals
    // list exactly once, and only after the `created` frame arrived (nothing else, such as a reconnect, loaded it).
    const createdFrameAt = frameReceivedAt.get(`${approvalId}:created`)!;
    const readsForCard = approvalReads.filter((at) => at >= requestedAt && at <= cardShownAt);
    expect(readsForCard).toHaveLength(1);
    expect(readsForCard[0]!).toBeGreaterThanOrEqual(createdFrameAt);
    const readsBefore = approvalReads.length;
    await page.waitForTimeout(5_000);
    expect(approvalReads.length).toBe(readsBefore);
    await card.click();
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/p/${PROJECT}/inbox/${approvalId}`);
    const detail = page.getByTestId("approval-detail");
    await expect(detail).toHaveAttribute("data-approval-id", approvalId);
    await expect(page.getByTestId("approval-detail-sentence")).toHaveText(`Claude Desktop asks to deploy revision ${baseRevision + 1} to preview.`);
    await expect(detail.getByRole("region", { name: "The plan this request is bound to" })).toBeVisible();
    // Opening it read nothing again: the listing is the one the Inbox already holds.
    expect(approvalReads.length).toBe(readsBefore);
    await page.getByTestId("approval-approve").click();
    await expect(detail).toHaveAttribute("data-status", "approved", { timeout: 5_000 });
    await expect(card).toHaveCount(0, { timeout: 5_000 });
    await expect.poll(() => inboxFrames.filter((f) => f.id === approvalId).map((f) => f.event)).toEqual(["created", "decided"]);

    // 5. The agent retries with the approval id: the deploy runs once.
    const deployed = await mcp("deploy_apply", { env: "preview", approvalId });
    expect(deployed.isError, JSON.stringify(deployed.json)).toBe(false);
    expect(typeof deployed.json.deploymentId).toBe("string");
    await expect.poll(() => inboxFrames.filter((f) => f.id === approvalId).map((f) => f.event)).toEqual(["created", "decided", "updated"]);

    // 6. Reusing the approval is refused.
    const reused = await mcp("deploy_apply", { env: "preview", approvalId });
    expect(reused.isError).toBe(true);
    expect(reused.json.error.code).toBe("APPROVAL_USED");
  });
});
