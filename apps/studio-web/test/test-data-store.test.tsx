// Story 11.25: a test run writes to the project's own test data. The Test popover says "Preparing a test space" while
// the first test makes that store and says the result ran on test data; a test whose request fails takes its queued
// steps and "Started workflow run" back; a preview with no sandbox has its own copy, apart from NOT_CONFIGURED.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { errorCopy } from "../src/copy/errors.ts";
import { WORKFLOW_TEST_COPY } from "../src/copy/workflows.ts";
import { WorkflowsPage } from "../src/pages/workflows/index.tsx";
import { useStudioStore } from "../src/store.ts";
import { DEFAULT_CATALOG } from "../src/types.ts";
import type { BlueprintState } from "../src/types.ts";

const BLUEPRINT: BlueprintState = {
  schemaVersion: 2,
  project: "acme-saas",
  identity: "stub",
  bricks: [{ id: "multi-workspace", config: {} }],
  entities: [],
  workflows: [
    {
      id: "wf_pick",
      name: "Pick a title",
      nodes: [
        { id: "trig", type: "core.webhook", label: "Order placed", data: {} },
        { id: "pick", type: "transform.pick", label: "Pick title", data: { path: "title" } },
      ],
      edges: [{ id: "e1", source: "trig", target: "pick", sourceHandle: "out", targetHandle: "in" }],
    },
  ],
  secretRefs: [],
};

function signIn(extra: Record<string, unknown> = {}) {
  useStudioStore.getState().resetStore({
    user: { id: "u_priya", email: "priya@example.com", name: "Priya" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
    activeOrgId: "org_1",
    activeProjectId: "acme-saas",
    currentRevision: 4,
    projectState: structuredClone(BLUEPRINT),
    catalog: DEFAULT_CATALOG,
    activeNav: "workflows",
    activeWorkflowId: "wf_pick",
    selection: { kind: "workflow", id: "wf_pick" },
    ...extra,
  });
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function testRunResponse() {
  const event = (nodeId: string) => ({
    eventId: `ev_${nodeId}`,
    runId: "run_test_1",
    workflowId: "wf_pick",
    revision: 4,
    nodeId,
    status: "succeeded",
    durationMs: 3,
    retries: 0,
    inputPreview: "{}",
    outputPreview: "{}",
    createdAt: "2026-12-09T10:00:00.000Z",
  });
  return {
    ok: true,
    runId: "run_test_1",
    workflowId: "wf_pick",
    revision: 4,
    triggerType: "test",
    workspaceId: "ws_1",
    status: "queued",
    runStatus: "succeeded",
    mode: "test",
    dataStore: "test",
    notSent: [],
    notRun: [],
    sentForReal: [],
    durationMs: 9,
    outputs: {},
    failed: {},
    skipped: [],
    stepEvents: [event("trig"), event("pick")],
  };
}

/** Holds each run request until `release` is called with its answer. */
function holdRuns(testDataExists: () => boolean) {
  const pending: Array<(res: Response) => void> = [];
  globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.includes("/workflows/wf_pick/runs") && method === "POST") return new Promise<Response>((resolve) => pending.push(resolve));
    if (url.includes("/api/projects/acme-saas/test-data")) {
      return json({
        ok: true,
        project: "acme-saas",
        testData: testDataExists()
          ? { exists: true, createdAt: "2026-12-09T10:00:00.000Z", lastUsedAt: "2026-12-09T10:00:00.000Z", expiresAt: "2026-12-12T10:00:00.000Z" }
          : { exists: false },
      });
    }
    return json({ ok: true, pinnedOutputs: {} });
  }) as unknown as typeof fetch;
  return {
    release(res: Response) {
      const next = pending.shift();
      if (!next) throw new Error("no run request is held");
      next(res);
    },
    held: () => pending.length,
  };
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <WorkflowsPage workflowId={null} />
    </QueryClientProvider>,
  );
}

async function openAndRun() {
  fireEvent.click(screen.getByTestId("workflow-test-button"));
  const popover = await screen.findByTestId("workflow-test");
  fireEvent.change(within(popover).getByTestId("workflow-test-payload"), { target: { value: '{"title":"Hello"}' } });
  fireEvent.click(within(popover).getByTestId("workflow-test-run"));
}

describe("story 11.25: test runs get their own test data", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  test("the first test says Preparing a test space while it runs, and its result says it ran on test data", async () => {
    signIn();
    let exists = false;
    const runs = holdRuns(() => exists);
    renderPage();
    await openAndRun();

    await waitFor(() => expect(runs.held()).toBe(1));
    // The whole title, with a real ellipsis (U+2026), not a substring.
    expect(WORKFLOW_TEST_COPY.preparing).toBe("Preparing a test space…");
    const preparing = await screen.findByTestId("workflow-test-preparing");
    expect(within(preparing).getByText("Preparing a test space…", { exact: true })).toBeTruthy();
    expect(screen.getByTestId("node-telemetry-badge-pick").getAttribute("data-status")).toBe("queued");

    exists = true;
    runs.release(json(testRunResponse()));
    await waitFor(() => expect(screen.getByTestId("workflow-test-result").getAttribute("data-passed")).toBe("true"));
    expect(screen.queryByTestId("workflow-test-preparing")).toBeNull();
    expect(screen.getByTestId("workflow-test-data-store").textContent).toBe(WORKFLOW_TEST_COPY.ranOnTestData);

    // The test data is read again after the run: a second test is not preparing anything.
    await waitFor(() =>
      expect(
        (globalThis.fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter(([u]) => String(u).includes("/test-data")).length,
      ).toBeGreaterThan(1),
    );
    fireEvent.click(screen.getByTestId("workflow-test-run"));
    await waitFor(() => expect(runs.held()).toBe(1));
    expect(screen.queryByTestId("workflow-test-preparing")).toBeNull();
    runs.release(json(testRunResponse()));
    await waitFor(() => expect(useStudioStore.getState().isRunningWorkflow).toBe(false));
  });

  test("a test whose request fails takes its queued steps and Started workflow run back, and says why", async () => {
    signIn();
    const runs = holdRuns(() => false);
    renderPage();
    await openAndRun();

    await waitFor(() => expect(runs.held()).toBe(1));
    expect(screen.getByTestId("node-telemetry-badge-pick").getAttribute("data-status")).toBe("queued");
    expect(useStudioStore.getState().liveAnnouncement).toContain("Started workflow run");
    expect(useStudioStore.getState().activeRunIdByWorkflow.wf_pick).toMatch(/^run_optimistic_/);

    runs.release(json({ error: { code: "PREVIEW_NOT_DEPLOYED", message: "no preview" } }, 503));
    const error = await screen.findByTestId("workflow-test-request-error");
    expect(error.textContent).toContain(errorCopy("PREVIEW_NOT_DEPLOYED").sentence);
    // No step reads as queued any more (a badge that stays shows the step's own state, as before the run).
    for (const id of ["trig", "pick"]) expect(screen.queryByTestId(`node-telemetry-badge-${id}`)?.getAttribute("data-status")).not.toBe("queued");
    const state = useStudioStore.getState();
    expect(state.activeRunIdByWorkflow.wf_pick).toBeUndefined();
    expect(state.nodeTelemetryByWorkflow.wf_pick).toBeUndefined();
    expect(state.liveAnnouncement).not.toContain("Started workflow run");
    expect(state.isRunningWorkflow).toBe(false);
  });

  test("a failed request puts back what an earlier run showed", async () => {
    const earlier = { trig: { status: "succeeded", durationMs: 2 } };
    signIn({ nodeTelemetryByWorkflow: { wf_pick: earlier }, activeRunIdByWorkflow: { wf_pick: "run_earlier" } });
    globalThis.fetch = vi.fn().mockImplementation(async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    const res = await useStudioStore.getState().executeWorkflowTestRun("wf_pick", { triggerPayload: {}, mode: "test" });
    expect(res.ok).toBe(false);
    const state = useStudioStore.getState();
    expect(state.nodeTelemetryByWorkflow.wf_pick).toEqual(earlier);
    expect(state.activeRunIdByWorkflow.wf_pick).toBe("run_earlier");
  });

  test("a preview with no sandbox has its own copy with the next step; NOT_CONFIGURED keeps its own", () => {
    const copy = errorCopy("PREVIEW_NOT_DEPLOYED");
    expect(copy.known).toBe(true);
    expect(copy.sentence).toBe("This project has no preview yet.");
    expect(copy.fix).toBe("Deploy a preview from Deploys, then try again.");
    expect(errorCopy("NOT_CONFIGURED").sentence).not.toBe(copy.sentence);
  });
});
