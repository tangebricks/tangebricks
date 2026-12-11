import { expect, test } from "@playwright/test";
import { assemble } from "@tangebricks/assembler";
import { catalog } from "@tangebricks/assembler/catalog";
import { canonicalSemanticPayload, semanticHash, toAssemblerBlueprint } from "@tangebricks/blueprint";
import type { BlueprintState } from "@tangebricks/blueprint";
import { computeBuildHash } from "../../studio-api/src/index.ts";
import { e2eProjectToken } from "./project-token.ts";
import { chooseSavedSecret, chooseSetting, fillSetting, insertPill, pills, saveStep, selectStep } from "./inspector-helpers.ts";
import { addStep, chooseTrigger } from "./canvas-helpers.ts";
import { createTable } from "./data-helpers.ts";
import { newProject } from "./shell-helpers.ts";

test.describe("UI-vs-MCP 'invoice -> email' buildHash & semanticHash Parity Proof (Real Backend)", () => {
  test("builds 'invoice -> email' SaaS backend in Chromium UI vs MCP tools, proves identical normalized semanticHash and assemble() buildHash, and co-authors live credit-wallet step on canvas within 2s", async ({
    page,
    request,
  }) => {
    await page.goto("/?newProject=invoice-ui");

    // Sign in as owner against real Better Auth + STUDIO_DB
    await page.getByTestId("auth-email-input").fill("alice@example.com");
    await page.getByTestId("auth-password-input").fill("password12345");
    await page.getByTestId("auth-submit-button").click();

    await expect(page.getByTestId("studio-shell")).toBeVisible();

    // Create empty project `invoice-ui` via UI button
    await newProject(page);
    await expect(page.getByTestId("project-switcher")).toHaveAttribute("data-project", "invoice-ui");
    await expect(page.getByTestId("env-chip")).toHaveAttribute("data-current-revision", "r0");

    // =========================================================================
    // SURFACE 1: Visual UI in Chromium (`invoice-ui`)
    // =========================================================================

    // 1. Enable bricks (`core-auth`, `credit-wallet` auto-enabling `multi-workspace`, `dynamic-entities`, `omnichannel-outbound`) and configure settings
    await page.getByTestId("sidebar-item-bricks").click();
    await expect(page.getByTestId("view-bricks")).toBeVisible();
    // Story 10.1: the catalog is its own tab.
    await page.getByRole("tab", { name: /^Catalog/ }).click();

    // Enable `core-auth` (also sets identity to `core-auth`)
    await page.getByTestId("catalog-brick-enable-core-auth").click();
    await page.getByTestId("brick-enable-confirm").click();
    await expect(page.getByTestId("catalog-brick-card-core-auth")).not.toHaveAttribute("data-state", "off");

    // Enable `credit-wallet` -> Dependency Preview auto-enables `multi-workspace` (`workspace-context`)
    await page.getByTestId("catalog-brick-enable-credit-wallet").click();
    await expect(page.getByTestId("brick-enable-sheet")).toBeVisible();
    await expect(page.getByTestId("brick-enable-requires")).toContainText("This will also turn on: Multi-Tenant Hierarchy.");
    await expect(page.getByTestId("brick-enable-req-multi-workspace")).toContainText("Provides workspace-context");
    await page.getByTestId("brick-enable-confirm").click();
    await expect(page.getByTestId("catalog-brick-card-multi-workspace")).not.toHaveAttribute("data-state", "off");
    await expect(page.getByTestId("catalog-brick-card-credit-wallet")).not.toHaveAttribute("data-state", "off");

    // Enable `dynamic-entities`
    await page.getByTestId("catalog-brick-enable-dynamic-entities").click();
    await page.getByTestId("brick-enable-confirm").click();
    await expect(page.getByTestId("catalog-brick-card-dynamic-entities")).not.toHaveAttribute("data-state", "off");

    // Enable `omnichannel-outbound`
    await page.getByTestId("catalog-brick-enable-omnichannel-outbound").click();
    await page.getByTestId("brick-enable-confirm").click();
    await expect(page.getByTestId("catalog-brick-card-omnichannel-outbound")).not.toHaveAttribute("data-state", "off");

    // Story 10.1: the project's bricks are the In your app tab.
    await page.getByRole("tab", { name: /^In your app/ }).click();
    // Configure `credit-wallet` settings via Right Dock Inspector form (`creditsPerUnit = 25`, `minOrderAmount = 100`)
    await page.getByTestId("enabled-brick-card-credit-wallet").click();
    await expect(page.getByTestId("inspector-brick-detail")).toBeVisible();
    // Story 10.4: credits per unit is a slider with its number input; the edits are one Save.
    const creditsInput = page.getByTestId("inspector-setting-creditsPerUnit").getByRole("textbox");
    await creditsInput.fill("25");
    await creditsInput.press("Enter");
    await page.getByTestId("inspector-setting-minOrderAmount").getByRole("textbox").fill("100");
    const inspector = page.locator("[data-slot=inspector]");
    await expect(inspector.locator("footer [role=status]")).toHaveText("2 unsaved fields");
    await inspector.getByRole("button", { name: "Save", exact: true }).click();
    await expect(inspector.locator("footer [role=status]")).toHaveCount(0);
    await expect(inspector.locator("footer").getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
    await expect(inspector.locator("footer").getByRole("button", { name: "Discard", exact: true })).toHaveCount(0);

    // 2. Create entity `invoices` (`amount: number`, `status: enum(draft|paid|void)`, `customer_email: string`) in Visual Entity Designer
    await page.getByTestId("sidebar-item-data").click();
    await expect(page.getByTestId("view-data")).toBeVisible();

    // Story 10.9: New table (the name and the first field), then each other field under Fields
    await createTable(page, "invoices", [
      { name: "amount", type: "number", required: true },
      { name: "status", type: "enum", values: "draft, paid, void", required: true },
      { name: "customer_email", type: "text", required: true },
    ]);

    // 3. Create secret `email_api_key` (`sec_email_api_key`) in Connections & Secrets Center and bind via `bind_secret_ref`
    await page.getByTestId("sidebar-item-connections").click();
    await expect(page.getByTestId("view-connections")).toBeVisible();

    await page.getByTestId("add-secret-button").click();
    // Story 11.10: the add-secret sheet; API key is its default kind
    await expect(page.getByTestId("secret-sheet")).toBeAttached();
    await page.getByTestId("secret-label-input").fill("email_api_key");
    await page.getByTestId("secret-handle-input").fill("sec_email_api_key");
    await page.getByTestId("secret-app-input").fill("omnichannel-outbound");
    await page.getByTestId("secret-value-input").fill("re_live_invoice_email_key_7788");
    await page.getByRole("combobox", { name: "Use it in" }).click();
    await page.getByRole("option", { name: "Brick core-auth: BETTER_AUTH_SECRET" }).click();
    await page.getByTestId("secret-sheet-submit").click();

    await expect(page.getByTestId("secret-row-sec_email_api_key")).toBeVisible();
    await expect(page.getByTestId("secret-key-hint-sec_email_api_key")).toHaveText("••••7788");

    // 4. Create workflow `"invoice-paid-email"` on the Canvas with zero typed '{{' characters
    await page.getByTestId("sidebar-item-workflows").click();
    await expect(page.getByTestId("view-workflows")).toBeVisible();

    await page.getByTestId("new-workflow-button").click();
    await page.getByTestId("new-workflow-name-input").fill("invoice-paid-email");
    await page.getByTestId("create-workflow-confirm").click();
    await expect(page.getByTestId("workflow-switcher")).toHaveAttribute("data-current", "wf-invoice-paid-email");

    // Story 9.6: the trigger is the event dynamic-entities declares (Entity Record Created), from 'Choose a trigger';
    // each later step is added at the '+' under the output it follows (the If's 'yes' for Format Template), connected.
    const trigNodeId = "trigger";
    const ifNodeId = "node-if-2";
    const formatNodeId = "node-format-template-3";
    const emailNodeId = "node-omnichannel-outbound-send-message-4";

    await chooseTrigger(page, "event", "dynamic-entities.record_created");
    await addStep(page, trigNodeId, "core.if", { id: ifNodeId });
    await addStep(page, ifNodeId, "core.format_template", { output: "true", id: formatNodeId });
    await addStep(page, formatNodeId, "omnichannel-outbound.send_message", { id: emailNodeId });

    // Configure Trigger node: bind to `invoices` entity
    await selectStep(page, trigNodeId);
    await chooseSetting(page, "entity", "invoices");
    await expect(page.getByTestId("dynamic-port-out-col-amount")).toHaveText("amount: number");
    await expect(page.getByTestId("dynamic-port-out-col-status")).toHaveText("status: string");
    await expect(page.getByTestId("dynamic-port-out-col-customer_email")).toHaveText("customer_email: string");
    await saveStep(page);

    // Configure `ifNodeId` via Data-Pill Picker (zero typed '{{' characters): status == "paid"
    await selectStep(page, ifNodeId);
    await insertPill(page, "field", trigNodeId, "record.status");
    await expect(pills(page, "field")).toHaveText(["status"]);
    await fillSetting(page, "value", "paid");
    await saveStep(page);

    // Configure `formatNodeId`: map `customer_email` and `amount` through "Data from earlier steps"
    await selectStep(page, formatNodeId);
    await insertPill(page, "to", trigNodeId, "record.customer_email");
    await expect(pills(page, "to")).toHaveText(["customer_email"]);
    await insertPill(page, "template", trigNodeId, "record.amount");
    await expect(pills(page, "template")).toHaveText(["amount"]);
    await saveStep(page);

    // Configure `emailNodeId`: bind `sec_email_api_key` and map `customer_email` + formatted `out`; Save sends
    // `update_node` and `bind_secret_ref` as one revision
    await selectStep(page, emailNodeId);
    await chooseSavedSecret(page, "sec_email_api_key");
    await insertPill(page, "to", trigNodeId, "record.customer_email");
    await expect(pills(page, "to")).toHaveText(["customer_email"]);
    await insertPill(page, "body", formatNodeId, "out");
    await expect(pills(page, "body")).toHaveCount(1);
    await saveStep(page);
    await expect(page.getByTestId("inspector-node-bound-secret-ref")).toContainText("sec_email_api_key");

    // 5. Reload the page (F5) and verify all bricks, entities, secret bindings, and workflow nodes/edges persist from BlueprintDO
    await page.reload();
    await expect(page.getByTestId("studio-shell")).toBeVisible();
    await expect(page.getByTestId("project-switcher")).toHaveAttribute("data-project", "invoice-ui");

    await page.getByTestId("sidebar-item-workflows").click();
    await expect(page.getByTestId("view-workflows")).toBeVisible();
    await expect(page.getByTestId(`canvas-node-${trigNodeId}`)).toBeVisible();
    await expect(page.getByTestId(`canvas-node-${ifNodeId}`)).toBeVisible();
    await expect(page.getByTestId(`canvas-node-${formatNodeId}`)).toBeVisible();
    await expect(page.getByTestId(`canvas-node-${emailNodeId}`)).toBeVisible();

    // 6. Trigger `POST /api/projects/invoice-ui/build`
    const uiBuildRes = await request.post("http://127.0.0.1:8787/api/projects/invoice-ui/build", {
      headers: {
        authorization: `Bearer ${await e2eProjectToken("invoice-ui")}`,
      },
    });
    expect(uiBuildRes.status()).toBe(200);
    const uiBuildJson = (await uiBuildRes.json()) as {
      project: string;
      revision: number;
      buildHash: string;
      files: number;
      bytes: number;
    };
    expect(uiBuildJson.project).toBe("invoice-ui");
    expect(uiBuildJson.files).toBeGreaterThan(0);

    // Fetch `invoice-ui` state and persisted build artifacts
    const uiStateRes = await request.get("http://127.0.0.1:8787/api/projects/invoice-ui", {
      headers: {
        authorization: `Bearer ${await e2eProjectToken("invoice-ui")}`,
      },
    });
    expect(uiStateRes.status()).toBe(200);
    const uiStatePayload = (await uiStateRes.json()) as {
      project: string;
      revision: number;
      semanticHash: string;
      state: BlueprintState;
    };

    const uiBuildArtifactRes = await request.get("http://127.0.0.1:8787/api/projects/invoice-ui/build", {
      headers: {
        authorization: `Bearer ${await e2eProjectToken("invoice-ui")}`,
      },
    });
    expect(uiBuildArtifactRes.status()).toBe(200);
    const uiBuildArtifacts = (await uiBuildArtifactRes.json()) as {
      buildHash: string;
      emittedFiles: Record<string, string>;
    };

    // =========================================================================
    // SURFACE 2: MCP Agent Tools (`invoice-mcp`)
    // =========================================================================
    let rpcId = 100;
    const callMcp = async <T = Record<string, unknown>>(toolName: string, args: Record<string, unknown>): Promise<T> => {
      // Story 0.15: an MCP token is bound to one project, so each call uses the token of the project it targets
      // (the MCP surface builds `invoice-mcp`; the co-author step below edits `invoice-ui`).
      const project = typeof args.project === "string" ? args.project : "invoice-mcp";
      const res = await request.post("http://127.0.0.1:8787/mcp", {
        headers: {
          authorization: `Bearer ${await e2eProjectToken(project)}`,
          "content-type": "application/json",
        },
        data: {
          jsonrpc: "2.0",
          id: rpcId++,
          method: "tools/call",
          params: {
            name: toolName,
            arguments: args,
          },
        },
      });
      expect(res.status()).toBe(200);
      const body = (await res.json()) as {
        result: { isError?: boolean; content: Array<{ type: string; text: string }> };
      };
      expect(body.result.isError ?? false).toBe(false);
      return JSON.parse(body.result.content[0]?.text ?? "{}") as T;
    };

    // MCP Step 1: the bricks `core-auth`, `multi-workspace`, `dynamic-entities`, `credit-wallet` (with settings) and
    // `omnichannel-outbound`. AD-V8: credit-wallet is a money brick, so the agent proposes them with `apply_ops` and Alice,
    // signed in to Studio, accepts the proposal (enable_brick would refuse the money brick for an agent).
    const bricksProposal = await callMcp<{ status: string; proposalId: string }>("apply_ops", {
      project: "invoice-mcp",
      summary: "Enable the invoice bricks",
      ops: [
        { opId: "mcp-brick-auth", type: "enable_brick", brickId: "core-auth" },
        { opId: "mcp-brick-ws", type: "enable_brick", brickId: "multi-workspace" },
        { opId: "mcp-brick-ent", type: "enable_brick", brickId: "dynamic-entities" },
        { opId: "mcp-brick-wallet", type: "enable_brick", brickId: "credit-wallet", config: { creditsPerUnit: 25, minOrderAmount: 100 } },
        { opId: "mcp-brick-out", type: "enable_brick", brickId: "omnichannel-outbound" },
      ],
    });
    expect(bricksProposal.status).toBe("pending");
    const acceptBricks = await page.request.post(`/api/projects/invoice-mcp/proposals/${encodeURIComponent(bricksProposal.proposalId)}/accept`, { data: {} });
    expect(acceptBricks.status()).toBe(200);

    // MCP Step 2: `define_entity` for `invoices`
    await callMcp("define_entity", {
      project: "invoice-mcp",
      entities: [
        {
          name: "invoices",
          workspaceScoped: true,
          fields: [
            { name: "amount", type: "number", required: true },
            {
              name: "status",
              type: "enum",
              required: true,
              values: ["draft", "paid", "void"],
            },
            {
              name: "customer_email",
              type: "text",
              required: true,
              maxLength: 500,
            },
          ],
        },
      ],
    });

    // MCP Step 3: `apply_ops` for identity, workflow `"invoice-paid-email"` (nodes + edges), and `bind_secret_ref`
    await callMcp("apply_ops", {
      project: "invoice-mcp",
      mode: "apply", // AD-V8: preview-safe edits an agent may apply directly
      summary: "Configure identity, invoice-paid-email workflow, and secretRefs",
      ops: [
        {
          opId: "mcp-id-1",
          type: "set_identity",
          identity: "core-auth",
        },
        {
          opId: "mcp-sec-1",
          type: "bind_secret_ref",
          targetKind: "brick",
          targetId: "core-auth",
          secretName: "BETTER_AUTH_SECRET",
          ref: "sec_email_api_key",
        },
        {
          opId: "mcp-sec-2",
          type: "bind_secret_ref",
          targetKind: "connection",
          targetId: emailNodeId,
          secretName: "AUTHORIZATION_BEARER",
          ref: "sec_email_api_key",
        },
        {
          opId: "mcp-wf-1",
          type: "add_workflow",
          workflow: {
            id: "wf-invoice-paid-email",
            name: "invoice-paid-email",
            trigger: { kind: "event", event: "dynamic-entities.record_created" },
            nodes: [
              {
                id: trigNodeId,
                type: "dynamic-entities.record_created",
                label: "Entity Record Created",
                data: { entity: "invoices" },
                // 'Choose a trigger' (story 9.5) places the trigger step at the canvas's first spot
                position: { x: 48, y: 48 },
              },
              {
                id: ifNodeId,
                type: "core.if",
                label: "If Condition",
                data: {
                  field: `{{steps.${trigNodeId}.output.record.status}}`,
                  operator: "eq",
                  value: "paid",
                },
              },
              {
                id: formatNodeId,
                type: "core.format_template",
                label: "Format Template",
                data: {
                  template: `{{steps.${trigNodeId}.output.record.amount}}`,
                  to: `{{steps.${trigNodeId}.output.record.customer_email}}`,
                },
              },
              {
                id: emailNodeId,
                type: "omnichannel-outbound.send_message",
                label: "Send Outbound Message",
                data: {
                  body: `{{steps.${formatNodeId}.output.out}}`,
                  channel: "email",
                  to: `{{steps.${trigNodeId}.output.record.customer_email}}`,
                },
              },
            ],
            edges: [
              {
                id: `e-${trigNodeId}-out-${ifNodeId}-in`,
                source: trigNodeId,
                target: ifNodeId,
                sourceHandle: "out",
                targetHandle: "in",
              },
              {
                id: `e-${ifNodeId}-true-${formatNodeId}-in`,
                source: ifNodeId,
                target: formatNodeId,
                sourceHandle: "true",
                targetHandle: "in",
              },
              {
                id: `e-${formatNodeId}-out-${emailNodeId}-in`,
                source: formatNodeId,
                target: emailNodeId,
                sourceHandle: "out",
                targetHandle: "in",
              },
            ],
          },
        },
      ],
    });

    // MCP Step 4: `build_project` on `invoice-mcp`
    const mcpBuildJson = await callMcp<{
      project: string;
      revision: number;
      files: number;
      bytes: number;
      hash: string;
    }>("build_project", {
      project: "invoice-mcp",
    });
    expect(mcpBuildJson.project).toBe("invoice-mcp");
    expect(mcpBuildJson.files).toBe(uiBuildJson.files);

    // Fetch `invoice-mcp` state and persisted build artifacts
    const mcpStateRes = await request.get("http://127.0.0.1:8787/api/projects/invoice-mcp", {
      headers: {
        authorization: `Bearer ${await e2eProjectToken("invoice-mcp")}`,
      },
    });
    expect(mcpStateRes.status()).toBe(200);
    const mcpStatePayload = (await mcpStateRes.json()) as {
      project: string;
      revision: number;
      semanticHash: string;
      state: BlueprintState;
    };

    const mcpBuildArtifactRes = await request.get("http://127.0.0.1:8787/api/projects/invoice-mcp/build", {
      headers: {
        authorization: `Bearer ${await e2eProjectToken("invoice-mcp")}`,
      },
    });
    expect(mcpBuildArtifactRes.status()).toBe(200);
    const mcpBuildArtifacts = (await mcpBuildArtifactRes.json()) as {
      buildHash: string;
      emittedFiles: Record<string, string>;
    };

    // =========================================================================
    // PARITY ASSERTIONS: Normalized `semanticHash` & `assemble()` `buildHash`
    // =========================================================================
    const uiSemantic = canonicalSemanticPayload(uiStatePayload.state);
    const mcpSemantic = canonicalSemanticPayload(mcpStatePayload.state);

    expect(uiSemantic.identity).toBe(mcpSemantic.identity);
    expect(uiSemantic.bricks).toEqual(mcpSemantic.bricks);
    expect(uiSemantic.entities).toEqual(mcpSemantic.entities);
    expect(uiSemantic.workflows).toEqual(mcpSemantic.workflows);
    expect(uiSemantic.secretRefs).toEqual(mcpSemantic.secretRefs);

    const normalizedUiHash = semanticHash({
      ...uiStatePayload.state,
      project: "invoice-ui",
    });
    const normalizedMcpHash = semanticHash({
      ...mcpStatePayload.state,
      project: "invoice-ui",
    });
    expect(normalizedMcpHash).toBe(normalizedUiHash);
    expect(normalizedUiHash).toBe(uiStatePayload.semanticHash);

    // Verify emitted `src/workflows.json` and `project.json` `secretRefs` are non-empty and byte-identical
    const uiWorkflowsJson = uiBuildArtifacts.emittedFiles["src/workflows.json"];
    const mcpWorkflowsJson = mcpBuildArtifacts.emittedFiles["src/workflows.json"];
    expect(uiWorkflowsJson).toBeDefined();
    expect(uiWorkflowsJson!.length).toBeGreaterThan(20);
    expect(mcpWorkflowsJson).toBe(uiWorkflowsJson);

    const uiProjectMeta = JSON.parse(uiBuildArtifacts.emittedFiles["project.json"] ?? "{}") as {
      secretRefs?: unknown[];
      workflows?: unknown[];
      bricks?: unknown[];
      entities?: unknown[];
    };
    const mcpProjectMeta = JSON.parse(mcpBuildArtifacts.emittedFiles["project.json"] ?? "{}") as {
      secretRefs?: unknown[];
      workflows?: unknown[];
      bricks?: unknown[];
      entities?: unknown[];
    };
    expect(Array.isArray(uiProjectMeta.secretRefs)).toBe(true);
    expect(uiProjectMeta.secretRefs!.length).toBe(2);
    expect(JSON.stringify(mcpProjectMeta.secretRefs)).toBe(JSON.stringify(uiProjectMeta.secretRefs));
    expect(JSON.stringify(mcpProjectMeta.workflows)).toBe(JSON.stringify(uiProjectMeta.workflows));

    // Verify `assemble()` `buildHash` is identical across UI and MCP
    const assembledUi = assemble(toAssemblerBlueprint({ ...uiStatePayload.state, project: "invoice-ui" }), catalog);
    const assembledMcp = assemble(toAssemblerBlueprint({ ...mcpStatePayload.state, project: "invoice-ui" }), catalog);
    expect(assembledUi.ok).toBe(true);
    expect(assembledMcp.ok).toBe(true);
    if (!assembledUi.ok || !assembledMcp.ok) {
      throw new Error("assemble() failed on UI or MCP blueprint");
    }

    const computedUiBuildHash = await computeBuildHash(assembledUi.files);
    const computedMcpBuildHash = await computeBuildHash(assembledMcp.files);
    expect(computedUiBuildHash).toBe(uiBuildJson.buildHash);
    expect(computedMcpBuildHash).toBe(computedUiBuildHash);
    expect(assembledMcp.files).toEqual(assembledUi.files);

    // =========================================================================
    // CO-AUTHOR CONTINUATION: MCP appends `credit-wallet.debit` to `invoice-ui`
    // =========================================================================
    const walletNodeId = "node-wallet-debit-5";
    const tCoAuthorStart = Date.now();
    // AD-V8: a credit-wallet debit node is a money change, so the agent proposes it and Alice accepts in Studio.
    const walletProposal = await callMcp<{ status: string; proposalId: string }>("apply_ops", {
      project: "invoice-ui",
      summary: "Append credit-wallet debit step after email dispatch",
      ops: [
        {
          opId: "coauthor-add-wallet-node",
          type: "add_node",
          workflowId: "wf-invoice-paid-email",
          node: {
            id: walletNodeId,
            type: "credit-wallet.debit",
            label: "Debit Invoice Credits",
            data: { amount: 1 },
          },
        },
        {
          opId: "coauthor-connect-wallet-edge",
          type: "connect_edges",
          workflowId: "wf-invoice-paid-email",
          edges: [
            {
              id: `e-${emailNodeId}-out-${walletNodeId}-in`,
              source: emailNodeId,
              target: walletNodeId,
              sourceHandle: "out",
              targetHandle: "in",
            },
          ],
        },
      ],
    });
    expect(walletProposal.status).toBe("pending");
    const acceptWallet = await page.request.post(`/api/projects/invoice-ui/proposals/${encodeURIComponent(walletProposal.proposalId)}/accept`, { data: {} });
    expect(acceptWallet.status()).toBe(200);

    await expect(page.getByTestId(`canvas-node-${walletNodeId}`)).toBeVisible({
      timeout: 2_000,
    });
    const coAuthorLatencyMs = Date.now() - tCoAuthorStart;
    expect(coAuthorLatencyMs).toBeLessThanOrEqual(2_000);

    await expect(page.getByTestId(`node-author-badge-${walletNodeId}`)).toHaveText("Claude Desktop");
  });
});
