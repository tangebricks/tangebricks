import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { STEP_TEST_COPY } from "../src/copy/workflows.ts";
import { WorkflowsPage } from "../src/pages/workflows/index.tsx";
import { useStudioStore } from "../src/store.ts";
import { DEFAULT_CATALOG } from "../src/types.ts";
import type { BlueprintState } from "../src/types.ts";
import { queryRunRow, runRow } from "./run-row.ts";

const CURRENT_R2_BLUEPRINT: BlueprintState = {
  schemaVersion: 2,
  project: "acme-saas",
  identity: "stub",
  bricks: [
    { id: "multi-workspace", config: {} },
    { id: "credit-wallet", config: { creditsPerUnit: 1, minOrderAmount: 1 } },
  ],
  entities: [],
  workflows: [
    {
      id: "wf_checkout",
      name: "Checkout Flow",
      nodes: [
        {
          id: "step_trigger",
          type: "core.manual",
          label: "Manual Trigger",
          data: {},
        },
        {
          id: "step_debit",
          type: "credit-wallet.debit",
          label: "Debit Wallet",
          data: { amount: 40 },
        },
      ],
      edges: [
        {
          id: "e_r2",
          source: "step_trigger",
          target: "step_debit",
          sourceHandle: "out",
          targetHandle: "in",
        },
      ],
    },
  ],
  secretRefs: [],
};

const HISTORICAL_R1_BLUEPRINT: BlueprintState = {
  ...CURRENT_R2_BLUEPRINT,
  workflows: [
    {
      id: "wf_checkout",
      name: "Checkout Flow",
      nodes: [
        {
          id: "step_trigger",
          type: "core.manual",
          label: "Manual Trigger",
          data: {},
        },
        {
          id: "step_removed_in_r2",
          type: "core.format_template",
          label: "Legacy Audit Step (r1 only)",
          data: { template: "Order={{steps.step_trigger.out.orderId}}" },
        },
        {
          id: "step_debit",
          type: "credit-wallet.debit",
          label: "Debit Wallet",
          data: { amount: 40 },
        },
      ],
      edges: [
        {
          id: "e1",
          source: "step_trigger",
          target: "step_removed_in_r2",
          sourceHandle: "out",
          targetHandle: "in",
        },
        {
          id: "e2",
          source: "step_removed_in_r2",
          target: "step_debit",
          sourceHandle: "out",
          targetHandle: "in",
        },
      ],
    },
  ],
};

describe("Run History Drawer, Historical Revision Replay & Run Replay Inspector", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    useStudioStore.getState().resetStore({
      user: { id: "u_alice", email: "alice@example.com", name: "Alice" },
      orgs: [{ id: "org_default", slug: "acme", name: "Acme", role: "owner" }],
      activeOrgId: "org_default",
      activeProjectId: "acme-saas",
      currentRevision: 2,
      projectState: structuredClone(CURRENT_R2_BLUEPRINT),
      catalog: DEFAULT_CATALOG,
      activeNav: "workflows",
      activeWorkflowId: "wf_checkout",
      rightDockOpen: true,
    });
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  test("filters runs in the Run History drawer, enters Run Replay on historical r1 graph (rendering deleted node step_removed_in_r2), and inspects retries, 16 KB truncation notice, and errorStack in RightDock", async () => {
    const sampleRuns = [
      {
        runId: "run_r1_hist",
        workflowId: "wf_checkout",
        revision: 1,
        triggerType: "manual",
        workspaceId: "ws_acme",
        status: "failed" as const,
        durationMs: 145,
        retries: 2,
        errorStack: "Error: Wallet debit failed after 2 retries\n    at debitWallet (wallet.ts:88:9)",
        startedAt: "2026-10-30T10:15:00.000Z",
        endedAt: "2026-10-30T10:15:00.145Z",
        failedNodeId: "step_debit",
        stepCount: 3,
      },
      {
        runId: "run_r2_ok",
        workflowId: "wf_checkout",
        revision: 2,
        triggerType: "webhook",
        workspaceId: "ws_acme",
        status: "succeeded" as const,
        durationMs: 28,
        retries: 0,
        startedAt: "2026-10-30T11:00:00.000Z",
        endedAt: "2026-10-30T11:00:00.028Z",
        failedNodeId: null,
        stepCount: 2,
      },
    ];

    globalThis.fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("/runs/run_r1_hist")) {
        return new Response(
          JSON.stringify({
            project: "acme-saas",
            env: "preview",
            run: sampleRuns[0],
            currentRevision: 2,
            historicalRevision: 1,
            isHistoricalRevision: true,
            historicalState: HISTORICAL_R1_BLUEPRINT,
            historicalWorkflow: HISTORICAL_R1_BLUEPRINT.workflows[0],
            stepEvents: [
              {
                eventId: "ev_1",
                runId: "run_r1_hist",
                workflowId: "wf_checkout",
                revision: 1,
                nodeId: "step_trigger",
                status: "succeeded",
                durationMs: 5,
                retries: 0,
                inputPreview: '{"orderId":"ord_77"}',
                outputPreview: '{"out":{"orderId":"ord_77"}}',
                createdAt: "2026-10-30T10:15:00.005Z",
              },
              {
                eventId: "ev_2",
                runId: "run_r1_hist",
                workflowId: "wf_checkout",
                revision: 1,
                nodeId: "step_removed_in_r2",
                status: "succeeded",
                durationMs: 12,
                retries: 0,
                inputPreview: '{"orderId":"ord_77"}',
                outputPreview: '{"__truncated":true,"originalBytes":24576,"preview":"Order=ord_77_large_payload"}',
                createdAt: "2026-10-30T10:15:00.017Z",
              },
              {
                eventId: "ev_3",
                runId: "run_r1_hist",
                workflowId: "wf_checkout",
                revision: 1,
                nodeId: "step_debit",
                status: "failed",
                durationMs: 128,
                retries: 2,
                inputPreview: '{"amount":40,"apiKey":"[REDACTED]"}',
                outputPreview: "{}",
                errorStack: "Error: Wallet debit failed after 2 retries\n    at debitWallet (wallet.ts:88:9)",
                createdAt: "2026-10-30T10:15:00.145Z",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      // Story 9.8: the server filters the runs (status, trigger, a start time); this stub filters by status.
      const status = new URL(url, "http://studio.test").searchParams.get("status");
      return new Response(
        JSON.stringify({
          project: "acme-saas",
          env: "preview",
          runs: sampleRuns.filter((run) => !status || run.status === status),
          nextCursor: null,
          hasMore: false,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    // Story 9.3: the Workflows page holds the canvas and the step's inspector (RightDock is off on this page). Story 9.8:
    // the runs drawer reads the runs through react-query.
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <WorkflowsPage workflowId={null} />
      </QueryClientProvider>,
    );

    // Initially at r2: `step_removed_in_r2` is NOT on the canvas
    expect(screen.queryByTestId("canvas-node-step_removed_in_r2")).toBeNull();

    // Story 9.8: Runs in the header opens the runs drawer with this workflow's runs.
    fireEvent.click(screen.getByTestId("workflow-runs-button"));
    expect(useStudioStore.getState().view.drawerTab).toBe("runs");
    const drawer = await screen.findByTestId("runs-drawer");
    await waitFor(() => {
      expect(runRow(drawer, "run_r1_hist")).toBeTruthy();
      expect(runRow(drawer, "run_r2_ok")).toBeTruthy();
    });
    expect(runRow(drawer, "run_r1_hist").textContent).toContain("Failed at Debit Wallet");

    // Filter by status = failed (the drawer's `runStatus`, set as the Status select does)
    act(() => useStudioStore.getState().setView({ runsStatus: "failed" }, { replace: true }));
    await waitFor(() => {
      expect(queryRunRow(drawer, "run_r2_ok")).toBeNull();
    });
    expect(runRow(drawer, "run_r1_hist")).toBeTruthy();

    // Pick `run_r1_hist` -> it is replayed on the canvas
    fireEvent.click(runRow(drawer, "run_r1_hist"));

    await waitFor(() => {
      expect(screen.getByTestId("run-replay-banner")).toBeTruthy();
      expect(screen.getByTestId("run-replay-historical-rev-badge")).toBeTruthy();
    });
    expect(useStudioStore.getState().view.replayRun).toBe("run_r1_hist");

    expect(screen.getByTestId("run-replay-banner").textContent).toContain("At r1");
    expect(screen.getByTestId("run-replay-banner").textContent).toContain("Failed at Debit Wallet");
    expect(screen.getByTestId("run-replay-historical-rev-badge").textContent).toContain("since r1");
    // The canvas is read-only while a run is replayed: the header says so.
    expect(screen.getByTestId("workflow-read-only").textContent).toContain("past run");

    // Historical node `step_removed_in_r2` is now rendered on the replay canvas!
    expect(screen.getByTestId("canvas-node-step_removed_in_r2")).toBeTruthy();
    expect(screen.getByTestId("node-telemetry-badge-step_removed_in_r2").getAttribute("data-status")).toBe("succeeded");
    expect(screen.getByTestId("node-telemetry-badge-step_debit").getAttribute("data-status")).toBe("failed");

    // Failed node `step_debit` is selected automatically -> Run Replay Inspector shows retries=2 and errorStack
    expect(screen.getByTestId("inspector-run-replay-panel")).toBeTruthy();
    expect(screen.getByTestId("replay-node-retries").textContent).toContain("2 retries");
    expect(screen.getByTestId("replay-node-duration").textContent).toContain("128 ms");
    expect(screen.getByTestId("replay-node-error-stack").textContent).toContain("Wallet debit failed after 2 retries");
    // The message is the copy, never the stack's first line; the raw stack sits under Details, collapsed.
    expect(screen.getByTestId("replay-node-error-message").textContent).toBe(STEP_TEST_COPY.replay.failedBody);
    expect(screen.getByTestId("replay-node-error-stack").querySelector("details")?.open).toBe(false);
    expect(screen.getByTestId("replay-node-input-preview").textContent).toContain("[REDACTED]");

    // Click `step_removed_in_r2` on the canvas -> Inspector shows 16 KB truncation notice badge
    fireEvent.click(screen.getByTestId("canvas-node-step_removed_in_r2"));
    await waitFor(() => {
      expect(screen.getByTestId("replay-preview-truncated-notice")).toBeTruthy();
    });
    expect(screen.getByTestId("replay-preview-truncated-notice").textContent).toContain("cut short at 16 KB");

    // Exit Replay -> restores current r2 graph without `step_removed_in_r2`
    fireEvent.click(screen.getByTestId("exit-run-replay-button"));
    await waitFor(() => {
      expect(screen.queryByTestId("run-replay-banner")).toBeNull();
      expect(screen.queryByTestId("canvas-node-step_removed_in_r2")).toBeNull();
    });
  });
});
