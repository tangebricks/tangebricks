import { expect, studioTest } from "./studio-test.ts";
import { E2E_MCP_TOKEN } from "./studio-server.ts";

const test = studioTest();

test.describe("Story 7.2 — Draft Branch / Proposal Mode, Visual Diff Review & Unified Activity Feed (Real Backend)", () => {
  test("renders added/modified/removed visual diff across Canvas + Bricks + Entities + Inspector, refuses a broken partial accept in Inbox, commits a partial accept, rejects a second proposal, survives F5 reload, and filters the History timeline by author", async ({
    page,
  }) => {
    await page.goto("/");

    // 1. Sign in as Alice (Owner) against real Better Auth + STUDIO_DB
    await page.getByTestId("auth-email-input").fill("alice@example.com");
    await page.getByTestId("auth-password-input").fill("password12345");
    await page.getByTestId("auth-submit-button").click();

    await expect(page.getByTestId("studio-shell")).toBeVisible();
    await expect(page.getByTestId("project-switcher")).toHaveAttribute("data-project", "acme-saas");
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", /^r\d+$/);
    const initBadgeText = await page.getByTestId("env-chip").getAttribute("data-current-revision");
    const baseRev = Number((initBadgeText ?? "r2").replace("r", ""));
    const rPlus1 = baseRev + 1;
    const rPlus2 = baseRev + 2;

    // 2. Commit next revision as human Alice adding `node-legacy` to `wf-billing` so the agent proposal can propose removing it
    const r3Res = await page.request.post("/api/projects/acme-saas/ops", {
      data: {
        baseRevision: baseRev,
        author: { type: "human", id: "alice" },
        summary: "Add legacy transform node to wf-billing",
        ops: [
          {
            opId: "r3-add-legacy",
            type: "add_node",
            workflowId: "wf-billing",
            node: {
              id: "node-legacy",
              type: "transform.pick",
              label: "Legacy Audit Node",
              data: { path: "legacy_field" },
            },
          },
          {
            opId: "r3-connect-legacy",
            type: "connect_edges",
            workflowId: "wf-billing",
            edges: [
              {
                id: "edge-legacy",
                source: "node-pick",
                target: "node-legacy",
                sourceHandle: "out",
                targetHandle: "in",
              },
            ],
          },
        ],
      },
    });
    expect(r3Res.status()).toBe(200);
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${rPlus1}`);

    // Switch to Workflows canvas view and confirm baseline r3 nodes
    await page.getByTestId("sidebar-item-workflows").click();
    await expect(page.getByTestId("canvas-node-node-trigger")).toBeVisible();
    await expect(page.getByTestId("canvas-node-node-pick")).toBeVisible();
    await expect(page.getByTestId("canvas-node-node-legacy")).toBeVisible();

    // 3. Agent submits Proposal #1 via real MCP JSON-RPC `/mcp` with `mode: "propose"`
    // Includes 4 ops: add_node (`node-added`), update_node (`node-pick`), remove_node (`node-legacy`), connect_edges (`edge-added`)
    const mcpRes1 = await page.request.post("/mcp", {
      headers: {
        authorization: `Bearer ${E2E_MCP_TOKEN}`,
        "content-type": "application/json",
        "x-mcp-client-id": "agent:claude-code",
        "x-mcp-client-name": "Claude Desktop",
      },
      data: {
        jsonrpc: "2.0",
        id: 702,
        method: "tools/call",
        params: {
          name: "apply_ops",
          arguments: {
            project: "acme-saas",
            baseRev: rPlus1,
            mode: "propose",
            summary: "Add node-added, update node-pick, and remove node-legacy",
            ops: [
              {
                opId: "prop-add-node",
                type: "add_node",
                workflowId: "wf-billing",
                node: {
                  id: "node-added",
                  type: "transform.pick",
                  label: "Calculate Invoice Tax",
                  data: { path: "amount_cents" },
                },
              },
              {
                opId: "prop-update-node",
                type: "update_node",
                workflowId: "wf-billing",
                nodeId: "node-pick",
                data: { path: "invoice.normalized_title" },
              },
              {
                opId: "prop-remove-node",
                type: "remove_node",
                workflowId: "wf-billing",
                nodeId: "node-legacy",
              },
              {
                opId: "prop-connect-edge",
                type: "connect_edges",
                workflowId: "wf-billing",
                edges: [
                  {
                    id: "edge-added",
                    source: "node-pick",
                    target: "node-added",
                    sourceHandle: "out",
                    targetHandle: "in",
                  },
                ],
              },
            ],
          },
        },
      },
    });
    expect(mcpRes1.status()).toBe(200);
    const mcpRpc1 = (await mcpRes1.json()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(mcpRpc1.result.isError).not.toBe(true);
    const proposalPayload1 = JSON.parse(mcpRpc1.result.content[0]!.text) as {
      proposalId: string;
      status: string;
      revision: number;
    };
    expect(proposalPayload1.status).toBe("pending");
    expect(proposalPayload1.revision).toBe(rPlus1);

    // 4. Mainline revision badge remains while proposal is pending, and the WS broadcast puts it in the sidebar's count
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${rPlus1}`);
    await expect(page.getByTestId("sidebar-item-inbox")).toHaveAccessibleName(/^Inbox,? [1-9]\d* to review$/, { timeout: 5000 });

    // 5. Story 8.5: the canvas preview opens from its URL (Inbox's Show on canvas leads here too) with the slim strip
    await page.goto(`/p/acme-saas/workflows/wf-billing?proposal=${proposalPayload1.proposalId}`);
    await expect(page.getByTestId("proposal-preview-strip")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("proposal-preview-strip")).toContainText("Previewing a suggested change");

    // Verify added node (+ Added), modified node (~ Changed), and removed node (- Removed) on canvas
    const addedNode = page.getByTestId("canvas-node-node-added");
    const modifiedNode = page.getByTestId("canvas-node-node-pick");

    await expect(addedNode).toBeVisible();
    await expect(page.getByTestId("diff-badge-added-node-added")).toHaveText("Added");
    await expect(page.getByTestId("diff-badge-changed-node-pick")).toHaveText("Changed");
    await expect(page.getByTestId("diff-badge-removed-node-legacy")).toHaveText("Removed");

    // Story 9.1: the step cards mark each change with a word and the removed step's name struck through.
    await expect(page.getByTestId("canvas-node-node-added")).toHaveAttribute("data-review", "added");
    await expect(page.getByTestId("canvas-node-node-pick")).toHaveAttribute("data-review", "changed");
    await expect(page.getByTestId("canvas-node-node-legacy")).toHaveAttribute("data-review", "removed");
    const removedDecoration = await page
      .getByTestId("canvas-node-node-legacy")
      .locator("[data-slot=step-name]")
      .evaluate((el) => window.getComputedStyle(el).textDecorationLine);
    expect(removedDecoration).toContain("line-through");

    // Click modified node -> verify side-by-side parameter diff in RightDock Inspector
    await modifiedNode.click();
    await expect(page.getByTestId("inspector-node-side-by-side-diff")).toBeVisible();
    await expect(page.getByTestId("inspector-node-side-by-side-diff")).toContainText("title");
    await expect(page.getByTestId("inspector-node-side-by-side-diff")).toContainText("invoice.normalized_title");

    // 6. Verify Visual Diff Review Mode survives full page reload (F5)
    await page.reload();
    await expect(page.getByTestId("studio-shell")).toBeVisible();
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${rPlus1}`);
    await expect(page.getByTestId("proposal-preview-strip")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("diff-badge-added-node-added")).toHaveText("Added");
    // the canvas offers no accept or reject: that happens in Inbox
    await expect(page.getByTestId("proposal-preview-strip").getByRole("button")).toHaveText(["Back to Inbox", "Exit preview"]);

    // 7. Per-op dependency guard, in Inbox (story 8.5): accepting the connection without the step it targets is refused
    await page.getByTestId("proposal-back-to-inbox").click();
    await expect(page.getByTestId("inbox-detail")).toHaveAttribute("data-proposal-id", proposalPayload1.proposalId, { timeout: 15_000 });
    const changeBox = (name: RegExp) => page.getByTestId("inbox-detail-changes").getByRole("checkbox", { name });
    await changeBox(/Added\s*Step\s*Calculate Invoice Tax/).click();
    await page.getByTestId("inbox-accept-selected").click();
    await expect(page.getByTestId("inbox-detail-error")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("inbox-detail")).toHaveAttribute("data-status", "pending");
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${rPlus1}`);

    // 8. Re-select the added step and leave out the removal (keep `node-legacy`): 3 of 4 accepted
    await changeBox(/Added\s*Step\s*Calculate Invoice Tax/).click();
    await changeBox(/Removed\s*Step\s*Legacy Audit Node/).click();
    await expect(page.getByTestId("inbox-accept-selected")).toContainText("Accept 3 changes");
    await page.getByTestId("inbox-accept-selected").click();

    // Mainline revision advances, and both `node-added` and `node-legacy` are on the mainline canvas
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${rPlus2}`);
    await expect(page.getByTestId("inbox-detail")).toHaveAttribute("data-status", "partially_accepted");
    await page.goto("/p/acme-saas/workflows/wf-billing");
    await expect(page.getByTestId("proposal-preview-strip")).toHaveCount(0);
    await expect(page.getByTestId("canvas-node-node-added")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("canvas-node-node-legacy")).toBeVisible();

    // 9. Agent submits Proposal #2 modifying Bricks + Entities (`configure_brick: credit-wallet`, `add_entity: audit_logs`)
    const mcpRes2 = await page.request.post("/mcp", {
      headers: {
        authorization: `Bearer ${E2E_MCP_TOKEN}`,
        "content-type": "application/json",
        "x-mcp-client-id": "agent:claude-code",
        "x-mcp-client-name": "Claude Desktop",
      },
      data: {
        jsonrpc: "2.0",
        id: 703,
        method: "tools/call",
        params: {
          name: "apply_ops",
          arguments: {
            project: "acme-saas",
            baseRev: rPlus2,
            mode: "propose",
            summary: "Reconfigure credit-wallet and add audit_logs entity",
            ops: [
              {
                opId: "p2-config-brick",
                type: "configure_brick",
                brickId: "credit-wallet",
                config: { creditsPerUnit: 25, minOrderAmount: 250 },
              },
              {
                opId: "p2-add-entity",
                type: "add_entity",
                entity: {
                  name: "audit_logs",
                  workspaceScoped: true,
                  fields: [{ name: "action_name", type: "text", required: true, maxLength: 120 }],
                },
              },
            ],
          },
        },
      },
    });
    expect(mcpRes2.status()).toBe(200);
    const mcpRpc2 = (await mcpRes2.json()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    const proposalPayload2 = JSON.parse(mcpRpc2.result.content[0]!.text) as {
      proposalId: string;
    };
    expect(proposalPayload2.proposalId).toBeTruthy();

    // Preview Proposal #2 on the Bricks page, then the Data page (the preview rides along), then Reject it in Inbox
    await page.goto(`/p/acme-saas/bricks?proposal=${proposalPayload2.proposalId}`);
    await expect(page.getByTestId("proposal-preview-strip")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("diff-badge-brick-changed-credit-wallet").first()).toBeVisible();

    await page.getByTestId("sidebar-item-data").click();
    await expect(page.getByTestId("proposal-preview-strip")).toBeVisible();
    await expect(page.getByTestId("diff-badge-entity-added-audit_logs")).toBeVisible();

    // Reject Proposal #2 in Inbox -> mainline rev stays unchanged
    await page.getByTestId("proposal-back-to-inbox").click();
    await expect(page.getByTestId("inbox-detail")).toHaveAttribute("data-proposal-id", proposalPayload2.proposalId, { timeout: 15_000 });
    await expect(page.getByTestId("proposal-preview-strip")).toHaveCount(0);
    await page.getByTestId("inbox-reject").click();
    await expect(page.getByTestId("inbox-detail")).toHaveAttribute("data-status", "rejected");
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", `r${rPlus2}`);

    // 10. History is one timeline (story 8.7; proposal statuses live in the Inbox now): filtering by an author keeps
    // only that author's entries, and filtering by everyone brings the rest back.
    await page.getByTestId("sidebar-item-history").click();
    await expect(page.getByTestId("view-history")).toBeVisible();
    const timeline = page.getByTestId("view-history").getByRole("listbox", { name: "Changes and deploys" });
    await expect(timeline.getByRole("option").first()).toBeVisible({ timeout: 15_000 });
    const everyone = await timeline.getByRole("option").count();
    await page.getByTestId("view-history").getByRole("combobox", { name: "Author" }).click();
    await page.getByRole("option", { name: "Claude Desktop", exact: true }).click();
    await expect.poll(() => new URL(page.url()).searchParams.get("author")).toBe("agent:Claude Desktop");
    await expect(timeline.getByRole("option").first()).toBeVisible();
    for (const text of await timeline.getByRole("option").allTextContents()) expect(text).toContain("Claude Desktop");
    await page.getByTestId("view-history").getByRole("combobox", { name: "Author" }).click();
    await page.getByRole("option", { name: "Anyone", exact: true }).click();
    await expect(timeline.getByRole("option")).toHaveCount(everyone);
  });
});
