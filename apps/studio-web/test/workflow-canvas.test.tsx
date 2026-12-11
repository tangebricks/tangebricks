import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StudioApp } from "../src/App.tsx";
import { computeDeterministicDagLayout, createSynthetic200NodeBlueprint } from "../src/components/WorkflowCanvasView.tsx";
import { useStudioStore } from "../src/store.ts";
import type { BlueprintState } from "../src/types.ts";
import { openMenu } from "./top-bar-helpers.ts";

const multiWorkflowBlueprint: BlueprintState = {
  schemaVersion: 2,
  project: "workflow-canvas-demo",
  identity: "core-auth",
  bricks: [
    { id: "core-auth", config: {} },
    { id: "multi-workspace", config: {} },
    { id: "credit-wallet", config: {} },
    { id: "in-app-notifications", config: {} },
  ],
  entities: [],
  workflows: [
    {
      id: "wf-billing",
      name: "Billing Credit Topup",
      trigger: { kind: "webhook", path: "/webhooks/stripe" },
      nodes: [
        { id: "n-start", type: "core.webhook", label: "Webhook Received", data: { source: "stripe" } },
        { id: "n-transform", type: "transform.pick", label: "Extract Amount", data: { path: "amount" } },
        {
          id: "n-credit",
          type: "credit-wallet.credit",
          label: "Add Wallet Credits",
          data: { currency: "USD", lastAuthor: "agent:claude-desktop" },
        },
      ],
      edges: [
        { id: "e1", source: "n-start", target: "n-transform", sourceHandle: "out", targetHandle: "in" },
        { id: "e2", source: "n-transform", target: "n-credit", sourceHandle: "out", targetHandle: "in" },
      ],
    },
    {
      id: "wf-digest",
      name: "Nightly Digest Schedule",
      trigger: { kind: "schedule", cron: "0 2 * * *" },
      nodes: [
        { id: "n-cron", type: "core.schedule", label: "2AM Cron Trigger", data: {} },
        { id: "n-send", type: "in-app-notifications.send", label: "Send Digest", data: {} },
      ],
      edges: [{ id: "e-digest-1", source: "n-cron", target: "n-send" }],
    },
  ],
  secretRefs: [],
};

describe("Story 2.5: Read-only @xyflow/react Workflow Canvas", () => {
  beforeEach(() => {
    useStudioStore.getState().resetStore();
  });

  afterEach(() => {
    cleanup();
  });

  it("1. computes deterministic layered DAG auto-layout when metadata.layout is missing without mutating the blueprint (AC 2)", () => {
    const wf = multiWorkflowBlueprint.workflows[0]!;
    const layoutA = computeDeterministicDagLayout(wf.nodes, wf.edges);
    const layoutB = computeDeterministicDagLayout(wf.nodes, wf.edges);

    expect(layoutA).toEqual(layoutB);
    // Story 9.1: steps have their input on top and outputs at the bottom, so levels run top to bottom.
    expect(layoutA["n-start"]!.y).toBeLessThan(layoutA["n-transform"]!.y);
    expect(layoutA["n-transform"]!.y).toBeLessThan(layoutA["n-credit"]!.y);
    expect(multiWorkflowBlueprint.metadata).toBeUndefined();

    const synthetic200 = createSynthetic200NodeBlueprint();
    expect(synthetic200.workflows[0]!.nodes).toHaveLength(200);
    expect(synthetic200.workflows[0]!.edges).toHaveLength(240);
  });

  // Story 9.1: the workflow switcher in the floating header replaces the select and the selector cards; steps are the
  // ui/canvas step cards (kind line, name, summary, ports on top and bottom, the author chip).
  it("2. renders the workflow switcher, the step cards with their kind, summary, ports and author chip, and switches workflows (AC 1, AC 2)", async () => {
    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
      orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
      activeOrgId: "org_1",
      projectState: multiWorkflowBlueprint,
      activeNav: "workflows",
    });

    render(<StudioApp />);

    const switcher = screen.getByTestId("workflow-switcher");
    expect(switcher.textContent).toContain("Billing Credit Topup");
    expect(screen.getByTestId("workflow-trigger-tag").textContent).toBe("Webhook trigger");
    expect(screen.queryByTestId("workflow-selector")).toBeNull();

    // The step cards: kind line, name, a settings summary, ports, and the author chip
    expect(screen.getByTestId("canvas-node-n-start").textContent).toContain("Trigger");
    expect(screen.getByTestId("canvas-node-n-transform").textContent).toContain("Extract Amount");
    expect(screen.getByTestId("canvas-node-n-transform").textContent).toContain("path: amount");
    const credit = screen.getByTestId("canvas-node-n-credit");
    expect(credit.getAttribute("aria-roledescription")).toBe("step");
    expect(credit.textContent).toContain("currency: USD");
    expect(credit.querySelector('[data-testid^="node-handle-in-n-credit-"]')).not.toBeNull();
    expect(credit.querySelector('[data-testid^="node-handle-out-n-credit-"]')).not.toBeNull();
    expect(screen.queryByTestId("node-handle-in-n-start-in")).toBeNull();
    // Story 12.15: an agent by its name (the robot icon marks it an agent), never an "agent:" id.
    expect(screen.getByTestId("node-author-badge-n-credit").textContent).toBe("claude-desktop");

    // Switch to wf-digest through the switcher's menu
    const menu = await openMenu("workflow-switcher");
    expect(within(menu).getByTestId("workflow-switcher-item-wf-billing").getAttribute("aria-checked")).toBe("true");
    await userEvent.setup().click(within(menu).getByTestId("workflow-switcher-item-wf-digest"));
    expect(await screen.findByTestId("canvas-node-n-cron")).toBeDefined();
    expect(screen.getByTestId("canvas-node-n-send")).toBeDefined();
    expect(screen.getByTestId("workflow-trigger-tag").textContent).toBe("Schedule trigger");
  });

  it("3. opens the step's inspector on node click or Enter key and toggles Accessible Outline View (AC 3; story 9.3: the page's inspector)", () => {
    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
      orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
      activeOrgId: "org_1",
      projectState: multiWorkflowBlueprint,
      activeNav: "workflows",
    });

    render(<StudioApp />);

    // Press Enter on focused node n-transform -> opens its inspector, with the steps it runs after and before
    const transformNode = screen.getByTestId("canvas-node-n-transform");
    fireEvent.keyDown(transformNode, { key: "Enter" });

    expect(screen.getByTestId("step-inspector").getAttribute("data-step")).toBe("n-transform");
    expect(screen.getByTestId("inspector-node-id").textContent).toBe("n-transform");
    expect(screen.getByTestId("inspector-node-type").textContent).toBe("transform.pick");
    expect(screen.getByTestId("inspector-node-incoming").textContent).toContain("Webhook Received");
    expect(screen.getByTestId("inspector-node-outgoing").textContent).toContain("Add Wallet Credits");

    // Toggle the outline (story 13.3: ui/list-row; the steps and their neighbours by name, never by id)
    const toggle = screen.getByTestId("workflow-outline-toggle");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    const outline = screen.getByTestId("workflow-outline-region");
    const row = outline.querySelector<HTMLElement>('[data-row-id="n-transform"]')!;
    expect(row.getAttribute("data-slot")).toBe("list-row");
    expect(row.textContent).toContain("Runs after Webhook Received · Leads to Add Wallet Credits");
    expect(row.textContent).not.toContain("n-start");
  });
});
