// Story 9.8 (R8; AD-2, AD-7, AD-10): the runs drawer's rows, the replayed run as URL state (loaded from `run=`, never
// made up when it can't load, cleared on Exit, on another page and on a project switch), 'Open in Monitor', and the
// runs list's invalidation by telemetry frames.
import { createEmptyBlueprint } from "@tangebricks/blueprint";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunHistoryItem } from "../src/api.ts";
import { errorCopy } from "../src/copy/errors.ts";
import { REPLAY_COPY } from "../src/copy/workflows.ts";
import { invalidateRunsOnFrame, runsKey, runsRequest } from "../src/data/runs.ts";
import { registerStudioNavigator } from "../src/navigation.ts";
import { WorkflowsPage } from "../src/pages/workflows/index.tsx";
import { ReplayBanner } from "../src/pages/workflows/replay-banner.tsx";
import { RunsDrawer, runRows } from "../src/pages/workflows/runs-drawer.tsx";
import { useStudioStore } from "../src/store.ts";
import type { BlueprintState, WorkflowDefinition } from "../src/types.ts";
import { openMore } from "./top-bar-helpers.ts";
import { findRunRow, runRow } from "./run-row.ts";

const WORKFLOW: WorkflowDefinition = {
  id: "wf-billing",
  name: "Billing",
  nodes: [
    { id: "trigger", type: "trigger.manual", label: "Start", data: {} },
    { id: "charge", type: "core.math", label: "Charge card", data: {} },
  ],
  edges: [{ id: "e1", source: "trigger", target: "charge" }],
};

const BLUEPRINT: BlueprintState = { ...createEmptyBlueprint("acme-saas"), workflows: [WORKFLOW] };

const NOW = Date.parse("2026-12-08T12:00:00.000Z");

function run(over: Partial<RunHistoryItem> = {}): RunHistoryItem {
  return {
    runId: "run_fail",
    workflowId: "wf-billing",
    revision: 3,
    triggerType: "webhook",
    workspaceId: "ws_1",
    status: "failed",
    durationMs: 1520,
    retries: 0,
    startedAt: "2026-12-08T11:55:00.000Z",
    failedNodeId: "charge",
    stepCount: 2,
    ...over,
  };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function detail(r: RunHistoryItem) {
  return {
    project: "acme-saas",
    env: "preview",
    run: r,
    currentRevision: 3,
    historicalRevision: r.revision,
    isHistoricalRevision: false,
    historicalState: BLUEPRINT,
    historicalWorkflow: WORKFLOW,
    stepEvents: [
      {
        eventId: "e1",
        runId: r.runId,
        workflowId: "wf-billing",
        revision: 3,
        nodeId: "trigger",
        status: "succeeded",
        durationMs: 2,
        retries: 0,
        inputPreview: "{}",
        outputPreview: "{}",
        createdAt: r.startedAt,
      },
      {
        eventId: "e2",
        runId: r.runId,
        workflowId: "wf-billing",
        revision: 3,
        nodeId: "charge",
        status: "failed",
        durationMs: 9,
        retries: 0,
        inputPreview: "{}",
        outputPreview: "{}",
        errorStack: "boom",
        createdAt: r.startedAt,
      },
    ],
  };
}

describe("runRows", () => {
  it("says the status in a word, names the failed step, and lists the run's facts and age", () => {
    const rows = runRows(
      [
        run(),
        run({ runId: "run_ok", status: "succeeded", failedNodeId: null, triggerType: "test", stepCount: 2, durationMs: 40, resolvedByRunId: null }),
        run({ runId: "run_retry", retryOfRunId: "run_fail", resolvedByRunId: "run_x", status: "running" }),
      ],
      WORKFLOW,
      NOW,
    );
    expect(rows[0]).toMatchObject({
      id: "run_fail",
      title: "Failed at Charge card",
      secondary: "r3 · Webhook · 1.5 s",
      status: { status: "danger", word: "Failed" },
      meta: "5 min ago",
    });
    expect(rows[0]?.tags).toBeUndefined();
    expect(rows[1]).toMatchObject({
      title: "2 steps",
      secondary: "r3 · Test run · 40 ms",
      status: { status: "ok", word: "Succeeded" },
      tags: [{ status: "neutral", word: "Test run" }],
    });
    expect(rows[2]).toMatchObject({ title: "Still running", status: { status: "info", word: "Running" } });
    expect(rows[2]?.tags?.map((t) => t.word)).toEqual(["Retry", "Resolved by retry"]);
    // story 13.4: a raw run id is never shown; the row's id still names the run
    for (const row of rows) expect(row.secondary).not.toMatch(/run_/);
  });

  it("asks the server with the filters, a time window as a start time", () => {
    expect(runsRequest({ workflowId: "wf-billing", env: "production", status: "failed", trigger: "", since: "1h" }, NOW)).toEqual({
      env: "production",
      workflowId: "wf-billing",
      status: "failed",
      from: "2026-12-08T11:00:00.000Z",
    });
  });
});

describe("the replayed run is URL state", () => {
  let navigations: Array<{ href: string; replace: boolean }> = [];
  let unregister: () => void = () => {};
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    useStudioStore.getState().resetStore({
      activeProjectId: "acme-saas",
      projects: [{ project: "acme-saas", orgId: "org_a", revision: 3, semanticHash: "h", updatedAt: "2026-12-04T00:00:00.000Z" }],
      projectState: structuredClone(BLUEPRINT),
      currentRevision: 3,
      activeNav: "workflows",
      activeWorkflowId: "wf-billing",
    });
    navigations = [];
    unregister = registerStudioNavigator((href, { replace }) => navigations.push({ href, replace: Boolean(replace) }));
  });

  afterEach(() => {
    unregister();
    cleanup();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("loads the run the URL names, selects its failed step and corrects the path with a replace", async () => {
    globalThis.fetch = vi.fn().mockImplementation(async (url: string) => (url.includes("/runs/run_fail") ? json(detail(run())) : json({ runs: [] })));
    useStudioStore.getState().applyRoute({ nav: "workflows", project: "acme-saas", selection: null, search: { run: "run_fail" } });
    await waitFor(() => expect(useStudioStore.getState().activeReplayRun?.run.runId).toBe("run_fail"));
    const state = useStudioStore.getState();
    expect(state.selection).toEqual({ kind: "node", id: "charge", workflowId: "wf-billing" });
    expect(navigations.at(-1)).toEqual({ href: "/p/acme-saas/workflows/wf-billing?step=charge&run=run_fail", replace: true });
    // Mirroring the same URL again loads nothing more.
    const calls = vi.mocked(globalThis.fetch).mock.calls.length;
    useStudioStore
      .getState()
      .applyRoute({ nav: "workflows", project: "acme-saas", selection: { kind: "node", id: "charge", workflowId: "wf-billing" }, search: { run: "run_fail" } });
    expect(vi.mocked(globalThis.fetch).mock.calls.length).toBe(calls);
  });

  it("keeps the URL's step on a reload", async () => {
    globalThis.fetch = vi.fn().mockImplementation(async () => json(detail(run())));
    useStudioStore.getState().applyRoute({
      nav: "workflows",
      project: "acme-saas",
      selection: { kind: "node", id: "trigger", workflowId: "wf-billing" },
      search: { run: "run_fail" },
    });
    await waitFor(() => expect(useStudioStore.getState().activeReplayRun).not.toBeNull());
    expect(useStudioStore.getState().selection).toEqual({ kind: "node", id: "trigger", workflowId: "wf-billing" });
  });

  it("never makes up a run: a run that can't load shows why, in words, with Exit", async () => {
    globalThis.fetch = vi.fn().mockImplementation(async () => json({ error: { code: "RUN_NOT_FOUND", message: "Run run_gone not found" } }, 404));
    useStudioStore.getState().applyRoute({ nav: "workflows", project: "acme-saas", selection: null, search: { run: "run_gone" } });
    await waitFor(() => expect(useStudioStore.getState().replayProblem).not.toBeNull());
    expect(useStudioStore.getState().activeReplayRun).toBeNull();
    expect(useStudioStore.getState().replayProblem).toMatchObject({ runId: "run_gone", code: "RUN_NOT_FOUND" });
    render(<ReplayBanner />);
    const problem = screen.getByTestId("run-replay-problem");
    expect(problem.textContent).toContain("That run no longer exists.");
    expect(problem.textContent).not.toMatch(/^RUN_NOT_FOUND$/m);
    act(() => screen.getByTestId("exit-run-replay-button").click());
    expect(useStudioStore.getState().replayProblem).toBeNull();
    expect(useStudioStore.getState().view.replayRun).toBe("");
    expect(navigations.at(-1)).toEqual({ href: "/p/acme-saas/workflows", replace: false });
  });

  it("Exit pushes the URL without the run; leaving the page or switching projects ends the replay", async () => {
    globalThis.fetch = vi.fn().mockImplementation(async () => json(detail(run())));
    await useStudioStore.getState().startRunReplay("run_fail");
    expect(navigations[0]).toEqual({ href: "/p/acme-saas/workflows?run=run_fail", replace: false });
    expect(useStudioStore.getState().activeReplayRun?.run.runId).toBe("run_fail");
    useStudioStore.getState().exitRunReplay();
    expect(useStudioStore.getState().activeReplayRun).toBeNull();
    expect(navigations.at(-1)).toEqual({ href: "/p/acme-saas/workflows/wf-billing?step=charge", replace: false });

    await useStudioStore.getState().startRunReplay("run_fail");
    useStudioStore.getState().applyRoute({ nav: "history", project: "acme-saas", selection: null, search: {} });
    expect(useStudioStore.getState().activeReplayRun).toBeNull();
    expect(useStudioStore.getState().view.replayRun).toBe("");

    useStudioStore
      .getState()
      .applyRoute({ nav: "workflows", project: "acme-saas", selection: null, search: { run: "run_fail", drawer: "runs", runStatus: "failed" } });
    await waitFor(() => expect(useStudioStore.getState().activeReplayRun).not.toBeNull());
    useStudioStore.getState().applyRoute({ nav: "workflows", project: "beta-app", selection: null, search: {} });
    const after = useStudioStore.getState();
    expect(after.activeReplayRun).toBeNull();
    expect(after.runHistoryDrawerOpen).toBe(false);
    expect(after.view).toMatchObject({ replayRun: "", runsStatus: "" });
  });

  it("an answer for a run the URL no longer names is dropped", async () => {
    let answer: (r: Response) => void = () => {};
    globalThis.fetch = vi.fn().mockImplementation(() => new Promise<Response>((resolve) => (answer = resolve)));
    const pending = useStudioStore.getState().startRunReplay("run_fail");
    useStudioStore.getState().exitRunReplay();
    answer(json(detail(run())));
    await pending;
    expect(useStudioStore.getState().activeReplayRun).toBeNull();
  });

  it("Open in Monitor leaves the replay for Monitor's Logs tab, filtered to the run (a push; story 11.8)", async () => {
    globalThis.fetch = vi.fn().mockImplementation(async () => json(detail(run())));
    await useStudioStore.getState().startRunReplay("run_fail");
    useStudioStore.getState().openRunInMonitor({ runId: "run_fail", workflowId: "wf-billing" });
    const state = useStudioStore.getState();
    expect(state.activeReplayRun).toBeNull();
    expect(state.activeNav).toBe("monitor");
    expect(navigations.at(-1)).toEqual({ href: "/p/acme-saas/monitor?tab=logs&workflow=wf-billing&run=run_fail", replace: false });
  });

  it("the drawer lists the workflow's runs; picking one replays it (a push)", async () => {
    globalThis.fetch = vi.fn().mockImplementation(async (url: string) => (url.includes("/runs/run_fail") ? json(detail(run())) : json({ runs: [run()] })));
    useStudioStore.getState().setWorkflowDrawer("runs");
    expect(navigations.at(-1)).toEqual({ href: "/p/acme-saas/workflows?drawer=runs", replace: false });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <RunsDrawer workflow={WORKFLOW} onTest={() => {}} testDisabledReason={null} />
      </QueryClientProvider>,
    );
    const option = await findRunRow("run_fail");
    expect(vi.mocked(globalThis.fetch).mock.calls[0]?.[0]).toContain("/api/projects/acme-saas/runs?env=preview&workflowId=wf-billing");
    act(() => option.click());
    await waitFor(() => expect(useStudioStore.getState().activeReplayRun?.run.runId).toBe("run_fail"));
    expect(navigations.some((n) => n.href === "/p/acme-saas/workflows?drawer=runs&run=run_fail" && !n.replace)).toBe(true);
    expect(runRow(screen.getByTestId("runs-drawer"), "run_fail").getAttribute("aria-selected")).toBe("true");
  });

  it("the drawer says why the runs didn't load, with Try again", async () => {
    globalThis.fetch = vi.fn().mockImplementation(async () => json({ error: { code: "FORBIDDEN_ROLE", message: "no" } }, 403));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <RunsDrawer workflow={WORKFLOW} onTest={() => {}} testDisabledReason={null} />
      </QueryClientProvider>,
    );
    await screen.findByRole("button", { name: "Try again" });
    expect(screen.getByTestId("runs-drawer").textContent).toContain(errorCopy("FORBIDDEN_ROLE").sentence);
  });
});

describe("invalidateRunsOnFrame", () => {
  it("marks the runs stale for a new run and for a run that ends, not for each step", () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    invalidateRunsOnFrame(client, "p-frames", { runId: "r1", runStatus: "running" });
    invalidateRunsOnFrame(client, "p-frames", { runId: "r1", runStatus: "running" });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[0]).toEqual({ queryKey: runsKey("p-frames") });
    invalidateRunsOnFrame(client, "p-frames", { runId: "r1", runStatus: "failed" });
    expect(spy.mock.calls.filter((call) => JSON.stringify(call[0]) === JSON.stringify({ queryKey: runsKey("p-frames") }))).toHaveLength(2);
  });

  it("marks the project's health stale when a run ends (story 11.7), not the environments list or another project's", () => {
    const client = new QueryClient();
    const health = ["p", "p-frames", "environments", "preview", "health", "24h"];
    const environments = ["p", "p-frames", "environments"];
    const other = ["p", "p-other", "environments", "preview", "health", "24h"];
    for (const key of [health, environments, other]) client.setQueryData(key, {});
    invalidateRunsOnFrame(client, "p-frames", { runId: "r2", runStatus: "running" });
    expect(client.getQueryState(health)?.isInvalidated).toBe(false);
    invalidateRunsOnFrame(client, "p-frames", { runId: "r2", runStatus: "succeeded" });
    expect(client.getQueryState(health)?.isInvalidated).toBe(true);
    expect(client.getQueryState(environments)?.isInvalidated).toBe(false);
    expect(client.getQueryState(other)?.isInvalidated).toBe(false);
  });
});

describe("the drawer's empty states and the banner's Rerun", () => {
  const originalFetch = globalThis.fetch;
  let navigations: Array<{ href: string; replace: boolean }> = [];
  let unregister: () => void = () => {};

  function signIn(role: "owner" | "viewer") {
    useStudioStore.getState().resetStore({
      user: { id: "u_1", email: "a@example.com", name: "A" },
      orgs: [{ id: "org_a", slug: "a", name: "A", role }],
      activeOrgId: "org_a",
      activeProjectId: "acme-saas",
      projectState: structuredClone(BLUEPRINT),
      currentRevision: 3,
      activeNav: "workflows",
      activeWorkflowId: "wf-billing",
    });
  }

  beforeEach(() => {
    navigations = [];
    unregister = registerStudioNavigator((href, { replace }) => navigations.push({ href, replace: Boolean(replace) }));
  });

  afterEach(() => {
    unregister();
    cleanup();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  function renderDrawer(onTest: () => void, testDisabledReason: string | null = null) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <RunsDrawer workflow={WORKFLOW} onTest={onTest} testDisabledReason={testDisabledReason} />
      </QueryClientProvider>,
    );
  }

  it("with no runs, teaches and offers Test; with filters, offers to show all runs (a replace)", async () => {
    signIn("owner");
    globalThis.fetch = vi.fn().mockImplementation(async () => json({ runs: [] }));
    const onTest = vi.fn();
    renderDrawer(onTest);
    await screen.findByText("No runs yet");
    act(() => screen.getByRole("button", { name: "Test the workflow" }).click());
    expect(onTest).toHaveBeenCalledTimes(1);
    cleanup();

    useStudioStore.getState().setWorkflowDrawer("runs");
    useStudioStore.getState().setView({ runsStatus: "failed" }, { replace: true });
    expect(navigations.at(-1)).toEqual({ href: "/p/acme-saas/workflows?drawer=runs&runStatus=failed", replace: true });
    renderDrawer(onTest);
    await screen.findByText("No runs match");
    expect(vi.mocked(globalThis.fetch).mock.calls.at(-1)?.[0]).toContain("status=failed");
    act(() => screen.getByRole("button", { name: "Show all runs" }).click());
    expect(useStudioStore.getState().view.runsStatus).toBe("");
    expect(navigations.at(-1)).toEqual({ href: "/p/acme-saas/workflows?drawer=runs", replace: true });
  });

  it("a viewer can look at runs; the banner's Rerun is disabled with the reason, and never offered for a test run", async () => {
    signIn("viewer");
    globalThis.fetch = vi.fn().mockImplementation(async () => json(detail(run())));
    await useStudioStore.getState().startRunReplay("run_fail");
    render(<ReplayBanner />);
    const rerun = screen.getByTestId("replay-banner-rerun");
    expect(rerun.getAttribute("aria-disabled") ?? String((rerun as HTMLButtonElement).disabled)).toMatch(/true/);
    expect(screen.getByTestId("run-replay-banner").textContent).toContain("Rerun from Charge card");
    cleanup();

    signIn("owner");
    globalThis.fetch = vi.fn().mockImplementation(async () => json(detail(run({ runId: "run_test", triggerType: "test" }))));
    await useStudioStore.getState().startRunReplay("run_test");
    render(<ReplayBanner />);
    const testRerun = screen.getByTestId("replay-banner-rerun");
    expect(testRerun.getAttribute("aria-disabled") ?? String((testRerun as HTMLButtonElement).disabled)).toMatch(/true/);
    expect(document.body.textContent).toContain("A test run can't be rerun.");
  });
});

// Story 9.8 review (HIGH 1, HIGH 2, MEDIUM 3-5, LOW 7): a rerun always runs in preview and asks first when a step from
// there on really sends; a replay is read-only for real (no change is sent, whatever the keyboard or toolbar does).
describe("reruns use preview; a replay is read-only", () => {
  const originalFetch = globalThis.fetch;
  let unregister: () => void = () => {};
  let requests: Array<{ url: string; method: string; body: string }> = [];

  // Now: Start -> Call bank (an HTTP request: it sends) -> Charge card. Then the run's revision also had "Old step".
  const SENDING: WorkflowDefinition = {
    id: "wf-billing",
    name: "Billing",
    nodes: [
      { id: "trigger", type: "trigger.manual", label: "Start", data: {} },
      { id: "call", type: "core.http_request", label: "Call bank", data: { url: "https://bank.example.com", method: "POST" } },
      { id: "charge", type: "core.math", label: "Charge card", data: {} },
    ],
    edges: [
      { id: "e1", source: "trigger", target: "call" },
      { id: "e2", source: "call", target: "charge" },
    ],
  };
  const THEN: WorkflowDefinition = { ...SENDING, nodes: [...SENDING.nodes, { id: "old", type: "core.math", label: "Old step", data: {} }] };

  function signIn(environment: "preview" | "production" = "preview") {
    useStudioStore.getState().resetStore({
      user: { id: "u_1", email: "a@example.com", name: "A" },
      orgs: [{ id: "org_a", slug: "a", name: "A", role: "owner" }],
      activeOrgId: "org_a",
      activeProjectId: "acme-saas",
      projectState: { ...structuredClone(BLUEPRINT), workflows: [structuredClone(SENDING)] },
      currentRevision: 3,
      activeNav: "workflows",
      activeWorkflowId: "wf-billing",
    });
    if (environment === "production") useStudioStore.setState((s) => ({ view: { ...s.view, environment: "production" } }));
  }

  beforeEach(() => {
    requests = [];
    unregister = registerStudioNavigator(() => {});
    globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      requests.push({ url, method, body: String(init?.body ?? "") });
      if (url.includes("/rerun")) return json({ runId: "run_new", retryOfRunId: "run_fail", workflowId: "wf-billing", status: "succeeded", stepEvents: [] });
      if (url.includes("/runs/run_fail")) return json({ ...detail(run()), historicalWorkflow: THEN });
      if (url.includes("/runs")) return json({ runs: [run()] });
      return json({ ok: true });
    });
  });

  afterEach(() => {
    unregister();
    cleanup();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  const sent = (part: string) => requests.filter((r) => r.method !== "GET" && r.url.includes(part));
  const select = (id: string) => act(() => useStudioStore.setState({ selection: { kind: "node", id, workflowId: "wf-billing" } }));

  it("a production replay can't rerun: the button says why and the store sends nothing", async () => {
    signIn("production");
    await useStudioStore.getState().startRunReplay("run_fail");
    expect(requests[0]?.url).toContain("env=production");
    render(<ReplayBanner />);
    const rerun = screen.getByTestId("replay-banner-rerun");
    expect(rerun.getAttribute("aria-disabled") ?? String((rerun as HTMLButtonElement).disabled)).toMatch(/true/);
    expect(document.body.textContent).toContain(REPLAY_COPY.rerunPreviewOnly);
    const res = await useStudioStore.getState().rerunFromNode("run_fail", "charge", true);
    expect(res).toMatchObject({ ok: false, error: REPLAY_COPY.rerunPreviewOnly });
    expect(sent("/rerun")).toHaveLength(0);
  });

  it("a rerun sends env preview; from a step before a sending step it asks first, naming the steps that send", async () => {
    signIn();
    await useStudioStore.getState().startRunReplay("run_fail");
    render(<ReplayBanner />);
    // From Charge card on nothing sends: the rerun starts at once, in preview.
    expect(screen.getByTestId("run-replay-banner").textContent).toContain("Rerun from Charge card");
    act(() => screen.getByTestId("replay-banner-rerun").click());
    await waitFor(() => expect(sent("/rerun")).toHaveLength(1));
    expect(JSON.parse(sent("/rerun")[0]!.body)).toMatchObject({ fromNodeId: "charge", env: "preview" });
    expect(screen.queryByTestId("replay-banner-rerun-confirm")).toBeNull();

    // From Start on, Call bank sends: a confirm names it, and nothing is sent until Rerun and send.
    select("trigger");
    act(() => screen.getByTestId("replay-banner-rerun").click());
    const confirm = screen.getByTestId("replay-banner-rerun-confirm");
    expect(
      within(confirm)
        .getAllByTestId("replay-banner-rerun-confirm-step")
        .map((li) => li.textContent),
    ).toEqual(["Call bank"]);
    expect(sent("/rerun")).toHaveLength(1);
    act(() => screen.getByTestId("replay-banner-rerun-confirm-send").click());
    await waitFor(() => expect(sent("/rerun")).toHaveLength(2));
    expect(JSON.parse(sent("/rerun")[1]!.body)).toMatchObject({ fromNodeId: "trigger", env: "preview", connectionSteps: ["call"] });
  });

  it("a step that is no longer in the workflow can't be rerun from; otherwise Rerun says it runs the current version", async () => {
    signIn();
    await useStudioStore.getState().startRunReplay("run_fail");
    render(<ReplayBanner />);
    select("old");
    const rerun = screen.getByTestId("replay-banner-rerun");
    expect(rerun.getAttribute("aria-disabled") ?? String((rerun as HTMLButtonElement).disabled)).toMatch(/true/);
    expect(document.body.textContent).toContain("Old step");
    expect(document.body.textContent).toContain(REPLAY_COPY.rerunMissingStep("Old step"));
    select("charge");
    expect((screen.getByTestId("replay-banner-rerun") as HTMLButtonElement).disabled).toBe(false);
    // The run was at r3 and the workflow is at r4 now: Rerun says it runs the workflow as it is now.
    act(() => useStudioStore.setState({ currentRevision: 4 }));
    expect(screen.getByTestId("replay-banner-rerun-note").textContent).toBe(REPLAY_COPY.rerunCurrentVersion);
  });

  it("the replay is keyed on run and environment: changing the environment loads the run again from there", async () => {
    signIn();
    useStudioStore.getState().applyRoute({ nav: "workflows", project: "acme-saas", selection: null, search: { run: "run_fail" } });
    await waitFor(() => expect(useStudioStore.getState().activeReplayRun).not.toBeNull());
    expect(requests.filter((r) => r.url.includes("/runs/run_fail")).map((r) => new URL(r.url, "http://x").searchParams.get("env"))).toEqual(["preview"]);
    useStudioStore.getState().applyRoute({ nav: "workflows", project: "acme-saas", selection: null, search: { run: "run_fail", env: "production" } });
    await waitFor(() => expect(useStudioStore.getState().activeReplayRun?.key).toBe("production:run_fail"));
    expect(requests.filter((r) => r.url.includes("/runs/run_fail")).map((r) => new URL(r.url, "http://x").searchParams.get("env"))).toEqual([
      "preview",
      "production",
    ]);
  });

  it("commitOps, undo and redo send nothing while the URL names a run, even before it has loaded", async () => {
    signIn();
    useStudioStore.setState((s) => ({ view: { ...s.view, replayRun: "run_fail" } }));
    const res = await useStudioStore.getState().commitOps([{ opId: "x", type: "rename_workflow", workflowId: "wf-billing", name: "New" }], "rename");
    expect(res).toMatchObject({ ok: false, error: REPLAY_COPY.readOnly });
    await useStudioStore.getState().undoLastBatch();
    await useStudioStore.getState().redoLastBatch();
    expect(requests.filter((r) => r.method !== "GET")).toHaveLength(0);
  });

  it("on the page: an arrow move in the runs list then Backspace deletes nothing; Auto-Layout and Paste are refused", async () => {
    signIn();
    useStudioStore.getState().setWorkflowDrawer("runs");
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <WorkflowsPage workflowId={null} />
      </QueryClientProvider>,
    );
    const option = await findRunRow("run_fail");
    act(() => option.click());
    await screen.findByTestId("run-replay-banner");
    fireEvent.keyDown(option, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "Backspace" });
    fireEvent.keyDown(window, { key: "Delete" });
    fireEvent.keyDown(window, { key: "v", ctrlKey: true });
    // Story 9.9: Auto-layout and Paste are in More, disabled with the replay's reason.
    const menu = await openMore();
    for (const id of ["more-autolayout", "more-paste", "more-delete"]) {
      expect(within(menu).getByTestId(id).getAttribute("aria-disabled")).toBe("true");
    }
    expect(within(menu).getByTestId("more-autolayout").textContent).toContain(REPLAY_COPY.readOnly);
    fireEvent.keyDown(menu, { key: "Escape" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(requests.filter((r) => r.method !== "GET")).toHaveLength(0);
    expect(useStudioStore.getState().projectState?.workflows[0]?.nodes.map((n) => n.id)).toEqual(["trigger", "call", "charge"]);
  });

  it("Close and Exit replay put focus back on Runs; a run that failed to load can be picked again", async () => {
    signIn();
    useStudioStore.getState().setWorkflowDrawer("runs");
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <WorkflowsPage workflowId={null} />
      </QueryClientProvider>,
    );
    const option = await findRunRow("run_fail");
    act(() => option.click());
    await screen.findByTestId("run-replay-banner");
    act(() => screen.getByTestId("exit-run-replay-button").click());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("workflow-runs-button")));

    // A run whose load failed: picking it again tries again.
    globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push({ url, method: "GET", body: "" });
      return url.includes("/runs/run_fail") ? json({ error: { code: "RUN_NOT_FOUND", message: "gone" } }, 404) : json({ runs: [run()] });
    });
    act(() => runRow(document.body, "run_fail").click());
    await screen.findByTestId("run-replay-problem");
    const before = requests.filter((r) => r.url.includes("/runs/run_fail")).length;
    act(() => runRow(document.body, "run_fail").click());
    await waitFor(() => expect(requests.filter((r) => r.url.includes("/runs/run_fail")).length).toBe(before + 1));

    act(() => screen.getByTestId("runs-drawer-close").click());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("workflow-runs-button")));
  });
});
