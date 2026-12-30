// Story 9.7 (R6, R7): the Test tab and the header's Test. A brick step tested without running says "Not sent" and shows
// what it would do, and is never offered to pin; the header's Test runs the workflow as a test (`mode: "test"`, no
// environment: production never runs a test) and lists what was not sent, sent for real and not run, with each failed
// step's what, why and fix; a replayed test run is never offered to rerun.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { STEP_TEST_COPY, WORKFLOW_TEST_COPY } from "../src/copy/workflows.ts";
import { WorkflowsPage } from "../src/pages/workflows/index.tsx";
import { useStudioStore } from "../src/store.ts";
import { DEFAULT_CATALOG } from "../src/types.ts";
import type { BlueprintState } from "../src/types.ts";

const SEND = "omnichannel-outbound.send_message";
const DRY = {
  out: {
    sent: false,
    mode: "dry",
    nodeType: SEND,
    summary: "Would send an email to priya@example.com.",
    wouldDo: { channel: "email", to: "priya@example.com", subject: "Low balance", body: "Your balance is below 50 credits." },
    note: "Nothing was sent.",
  },
};

const BLUEPRINT: BlueprintState = {
  schemaVersion: 2,
  project: "acme-saas",
  identity: "stub",
  bricks: [
    { id: "multi-workspace", config: {} },
    { id: "omnichannel-outbound", config: {} },
  ],
  entities: [],
  workflows: [
    {
      id: "wf_alert",
      name: "Low balance alert",
      nodes: [
        { id: "trig", type: "core.webhook", label: "Balance changed", data: {} },
        { id: "check", type: "core.if", label: "Below 50", data: { field: "balance", operator: "lt", value: 50 } },
        { id: "send", type: SEND, label: "Send message", data: { channel: "email" } },
      ],
      edges: [
        { id: "e1", source: "trig", target: "check", sourceHandle: "out", targetHandle: "in" },
        { id: "e2", source: "check", target: "send", sourceHandle: "true", targetHandle: "in" },
      ],
    },
  ],
  secretRefs: [],
};

function signIn(role: "owner" | "viewer", extra: Record<string, unknown> = {}) {
  useStudioStore.getState().resetStore({
    user: { id: "u_priya", email: "priya@example.com", name: "Priya" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
    activeProjectId: "acme-saas",
    currentRevision: 4,
    projectState: structuredClone(BLUEPRINT),
    catalog: DEFAULT_CATALOG,
    activeNav: "workflows",
    activeWorkflowId: "wf_alert",
    ...extra,
  });
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function testRunResponse(over: Record<string, unknown> = {}) {
  const event = (nodeId: string, output: unknown, status = "succeeded") => ({
    eventId: `ev_${nodeId}`,
    runId: "run_test_1",
    workflowId: "wf_alert",
    revision: 4,
    nodeId,
    status,
    durationMs: 3,
    retries: 0,
    inputPreview: "{}",
    outputPreview: JSON.stringify(output),
    createdAt: "2026-12-08T10:00:00.000Z",
  });
  return {
    ok: true,
    runId: "run_test_1",
    workflowId: "wf_alert",
    revision: 4,
    triggerType: "test",
    workspaceId: "ws_1",
    status: "queued",
    runStatus: "succeeded",
    mode: "test",
    notSent: ["send"],
    notRun: [],
    sentForReal: [],
    durationMs: 14,
    outputs: { trig: { out: { balance: 20 } }, check: { out: { balance: 20 } }, send: DRY },
    failed: {},
    skipped: [],
    stepEvents: [event("trig", { out: { balance: 20 } }), event("check", { out: { balance: 20 } }), event("send", DRY)],
    ...over,
  };
}

describe("story 9.7: test a step and the workflow", () => {
  const originalFetch = globalThis.fetch;
  let requests: Array<{ url: string; method: string; body: unknown }>;

  beforeEach(() => {
    requests = [];
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  function mockFetch(handler: (url: string, method: string, body: unknown) => Response | null) {
    globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined;
      requests.push({ url, method, body });
      return handler(url, method, body) ?? json({ ok: true, pinnedOutputs: {} });
    }) as unknown as typeof fetch;
  }

  test("a brick step's test says Not sent, shows the message that would be sent as a table, and offers no Pin", async () => {
    signIn("owner", { selection: { kind: "node", id: "send", workflowId: "wf_alert" } });
    mockFetch((url) =>
      url.endsWith("/nodes/send/test-step")
        ? json({
            ok: true,
            runId: "rehearsal:send",
            workflowId: "wf_alert",
            revision: 4,
            nodeId: "send",
            nodeType: SEND,
            status: "succeeded",
            mode: "dry",
            sent: false,
            durationMs: 2,
            inputPreview: "{}",
            outputPreview: JSON.stringify(DRY),
            output: DRY,
          })
        : null,
    );
    render(<WorkflowsPage workflowId={null} />);
    fireEvent.click(screen.getByRole("tab", { name: "Test" }));
    fireEvent.change(screen.getByTestId("test-step-input-editor"), { target: { value: '{"recipient":"priya@example.com"}' } });
    fireEvent.click(screen.getByTestId("run-test-step-button"));

    await waitFor(() => expect(screen.getByTestId("test-step-not-sent").textContent).toBe(STEP_TEST_COPY.notSent));
    expect(screen.getByTestId("test-step-status-badge").textContent).toContain("Succeeded");
    expect(screen.getByTestId("test-step-would-do").textContent).toContain("Would send an email to priya@example.com.");
    expect(screen.getByTestId("test-step-would-do").textContent).toContain(STEP_TEST_COPY.notSentNote);
    const table = screen.getByTestId("test-step-output-table");
    expect(table.textContent).toContain("to");
    expect(table.textContent).toContain("priya@example.com");
    expect(table.textContent).toContain("Your balance is below 50 credits.");
    // A dry output is not real data: never offered to pin (DRY_OUTPUT_NOT_PINNABLE).
    expect(screen.queryByTestId("pin-node-output-button")).toBeNull();
    const call = requests.find((r) => r.url.endsWith("/nodes/send/test-step"));
    expect(call?.body).toMatchObject({ nodeType: SEND, input: { recipient: "priya@example.com" } });
  });

  test("the header's Test runs the workflow as a test with the sample payload; dots and Not sent show; the step's Test tab shows that run", async () => {
    signIn("owner", { selection: { kind: "workflow", id: "wf_alert" } });
    mockFetch((url, method) => (url.endsWith("/workflows/wf_alert/runs") && method === "POST" ? json(testRunResponse()) : null));
    render(<WorkflowsPage workflowId={null} />);

    fireEvent.click(screen.getByTestId("workflow-test-button"));
    const popover = await screen.findByTestId("workflow-test");
    fireEvent.change(within(popover).getByTestId("workflow-test-payload"), { target: { value: '{"balance":20}' } });
    fireEvent.click(within(popover).getByTestId("workflow-test-run"));

    await waitFor(() => expect(screen.getByTestId("workflow-test-result").getAttribute("data-passed")).toBe("true"));
    const run = requests.find((r) => r.url.endsWith("/workflows/wf_alert/runs"));
    // A test, in preview: no environment is sent (production never runs a test).
    expect(run?.body).toEqual({
      triggerPayload: { balance: 20 },
      mode: "test",
      usePinnedOutputs: true,
      listedWorkflow: JSON.parse(
        JSON.stringify((({ nodes, edges }) => ({ nodes, edges }))(useStudioStore.getState().projectState!.workflows.find((w) => w.id === "wf_alert")!)),
      ),
    });
    expect(screen.getByTestId("workflow-test-not-sent-send").textContent).toBe("Send message");
    expect(screen.queryByTestId("workflow-test-sent-for-real")).toBeNull();
    expect(screen.getByTestId("workflow-test-result").textContent).toContain(WORKFLOW_TEST_COPY.nothingLeft);
    // Every dot is green; Send message says Not sent.
    for (const id of ["trig", "check", "send"]) expect(screen.getByTestId(`node-telemetry-badge-${id}`).getAttribute("data-status")).toBe("succeeded");
    expect(screen.getByTestId("node-test-mark-send").getAttribute("data-mark")).toBe("not_sent");
    expect(screen.queryByTestId("node-test-mark-check")).toBeNull();
    // The payload is remembered for the workflow.
    expect(useStudioStore.getState().testPayloadByWorkflow.wf_alert).toBe('{"balance":20}');

    // Send message's Test tab shows its result in that run: the message that would be sent, as a table.
    act(() => useStudioStore.getState().selectItem({ kind: "node", id: "send", workflowId: "wf_alert" }));
    fireEvent.click(await screen.findByRole("tab", { name: "Test" }));
    expect(screen.getByTestId("test-step-result-container").textContent).toContain(STEP_TEST_COPY.fromRun);
    expect(screen.getByTestId("test-step-not-sent")).toBeTruthy();
    expect(screen.getByTestId("test-step-output-table").textContent).toContain("priya@example.com");
    expect(screen.queryByTestId("pin-node-output-button")).toBeNull();
  });

  test("Test names the steps that can really send before it runs, and lets only those use a saved connection", async () => {
    signIn("owner", { selection: { kind: "workflow", id: "wf_alert" } });
    useStudioStore.setState((s) => ({
      projectState: {
        ...s.projectState!,
        workflows: s.projectState!.workflows.map((w) =>
          w.id === "wf_alert"
            ? {
                ...w,
                nodes: [...w.nodes, { id: "call", type: "core.http_request", label: "Call API", data: { method: "post", url: "https://example.com/hook" } }],
              }
            : w,
        ),
      },
    }));
    mockFetch((url, method) => (url.endsWith("/workflows/wf_alert/runs") && method === "POST" ? json(testRunResponse()) : null));
    render(<WorkflowsPage workflowId={null} />);
    fireEvent.click(screen.getByTestId("workflow-test-button"));
    const popover = await screen.findByTestId("workflow-test");
    const before = within(popover).getByTestId("workflow-test-will-send");
    expect(before.textContent).toContain(WORKFLOW_TEST_COPY.willSend(1));
    expect(within(before).getByTestId("workflow-test-will-send-call").textContent).toBe("Call API");
    fireEvent.click(within(popover).getByTestId("workflow-test-run"));
    await waitFor(() => expect(requests.some((r) => r.url.endsWith("/workflows/wf_alert/runs"))).toBe(true));
    expect(requests.find((r) => r.url.endsWith("/workflows/wf_alert/runs"))?.body).toMatchObject({ mode: "test", connectionSteps: ["call"] });
  });

  test("a test refused because the workflow changed loads the workflow again", async () => {
    signIn("owner", { selection: { kind: "workflow", id: "wf_alert" } });
    const { projectState } = useStudioStore.getState();
    const project = useStudioStore.getState().activeProjectId!;
    const changed = {
      ...projectState!,
      workflows: projectState!.workflows.map((w) =>
        w.id === "wf_alert" ? { ...w, nodes: [...w.nodes, { id: "call", type: "core.http_request", label: "Call API", data: {} }] } : w,
      ),
    };
    mockFetch((url, method) => {
      if (url.endsWith("/workflows/wf_alert/runs") && method === "POST")
        return json({ error: { code: "WORKFLOW_CHANGED_SINCE_LISTED", message: "changed" } }, 409);
      return url.endsWith(`/api/projects/${project}`) ? json({ project, revision: 99, state: changed, readiness: { ready: true, needs: [] } }) : null;
    });
    render(<WorkflowsPage workflowId={null} />);
    fireEvent.click(screen.getByTestId("workflow-test-button"));
    const popover = await screen.findByTestId("workflow-test");
    expect(within(popover).queryByTestId("workflow-test-will-send")).toBeNull();
    fireEvent.click(within(popover).getByTestId("workflow-test-run"));
    expect((await screen.findByTestId("workflow-test-will-send-call")).textContent).toBe("Call API");
    expect(screen.getByTestId("workflow-test-request-error").textContent).toContain("The workflow changed, so nothing was run.");
  });

  test("a failed test run lists the step's what, why and fix; Show opens that step's Test tab; sent for real is a warning", async () => {
    signIn("owner", { selection: { kind: "workflow", id: "wf_alert" } });
    const failing = testRunResponse({
      runStatus: "failed",
      notSent: [],
      sentForReal: ["check"],
      outputs: { trig: { out: { balance: 20 } }, check: { out: { balance: 20 } } },
      failed: { send: "DRY_RUN_INVALID_INPUT: recipient" },
      stepErrors: {
        send: {
          message: "m",
          whatHappened: "Send message can't send this message.",
          why: "The recipient isn't an email address or a phone number.",
          whatToDo: "Set the recipient to an email address.",
          field: "recipient",
        },
      },
      stepEvents: [],
    });
    mockFetch((url, method) => (url.endsWith("/workflows/wf_alert/runs") && method === "POST" ? json(failing) : null));
    render(<WorkflowsPage workflowId={null} />);

    fireEvent.click(screen.getByTestId("workflow-test-button"));
    fireEvent.click(within(await screen.findByTestId("workflow-test")).getByTestId("workflow-test-run"));

    await waitFor(() => expect(screen.getByTestId("workflow-test-result").getAttribute("data-passed")).toBe("false"));
    expect(screen.getByTestId("workflow-test-error-what-send").textContent).toBe("Send message can't send this message.");
    expect(screen.getByTestId("workflow-test-error-why-send").textContent).toBe("The recipient isn't an email address or a phone number.");
    expect(screen.getByTestId("workflow-test-error-fix-send").textContent).toBe("Set the recipient to an email address.");
    expect(screen.getByTestId("workflow-test-sent-for-real-check").textContent).toBe("Below 50");
    expect(screen.getByTestId("workflow-test-result").textContent).toContain(WORKFLOW_TEST_COPY.sentCount(1));
    expect(screen.getByTestId("workflow-test-result").getAttribute("role")).toBe("status");

    fireEvent.click(screen.getByTestId("workflow-test-show-send"));
    await waitFor(() => expect(screen.getByTestId("step-inspector").getAttribute("data-step")).toBe("send"));
    expect(screen.getByRole("tab", { name: "Test" }).getAttribute("aria-selected")).toBe("true");
    // Focus lands on the step's error card, not back on the header's Test.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("test-step-error-card")));
    expect(screen.getByTestId("test-step-error-why").textContent).toBe("The recipient isn't an email address or a phone number.");
    // The error jumps to the setting it names.
    fireEvent.click(screen.getByTestId("test-step-error-focus-field"));
    expect(useStudioStore.getState().highlightedInspectorField).toBe("recipient");
  });

  test("a test run that passed but sent steps for real says how many, as a warning, and announces it", async () => {
    signIn("owner", { selection: { kind: "workflow", id: "wf_alert" } });
    mockFetch((url, method) =>
      url.endsWith("/workflows/wf_alert/runs") && method === "POST" ? json(testRunResponse({ notSent: [], sentForReal: ["check", "send"] })) : null,
    );
    render(<WorkflowsPage workflowId={null} />);
    fireEvent.click(screen.getByTestId("workflow-test-button"));
    fireEvent.click(within(await screen.findByTestId("workflow-test")).getByTestId("workflow-test-run"));
    await waitFor(() => expect(screen.getByTestId("workflow-test-sent-headline").textContent).toContain("2 steps were sent for real"));
    expect(screen.getByTestId("workflow-test-result").textContent).not.toContain(WORKFLOW_TEST_COPY.passed);
    expect(useStudioStore.getState().liveAnnouncement).toContain("2 steps were sent for real");
  });

  test("an HTTP step says before the test that it really sends, and its result says Sent for real", async () => {
    const state = structuredClone(BLUEPRINT);
    state.workflows[0]!.nodes.push({ id: "call", type: "core.http_request", label: "Call API", data: { method: "post", url: "https://example.com/hook" } });
    state.workflows[0]!.edges.push({ id: "e3", source: "check", target: "call", sourceHandle: "true", targetHandle: "in" });
    signIn("owner", { projectState: state, selection: { kind: "node", id: "call", workflowId: "wf_alert" } });
    const real = { out: { status: 200, body: { ok: true } } };
    mockFetch((url) =>
      url.endsWith("/nodes/call/test-step")
        ? json({
            ok: true,
            runId: "rehearsal:call",
            workflowId: "wf_alert",
            revision: 4,
            nodeId: "call",
            nodeType: "core.http_request",
            status: "succeeded",
            durationMs: 40,
            inputPreview: "{}",
            outputPreview: JSON.stringify(real),
            output: real,
          })
        : null,
    );
    render(<WorkflowsPage workflowId={null} />);
    fireEvent.click(screen.getByRole("tab", { name: "Test" }));
    // Before it runs: a plain note, and the button says what it does.
    expect(screen.getByTestId("test-step-sends-for-real").textContent).toContain(STEP_TEST_COPY.sendsForReal);
    expect(screen.getByTestId("run-test-step-button").textContent).toContain(STEP_TEST_COPY.sendRequest);
    fireEvent.click(screen.getByTestId("run-test-step-button"));
    await waitFor(() => expect(screen.getByTestId("test-step-sent-for-real").textContent).toBe(STEP_TEST_COPY.sentForReal));
    expect(screen.getByTestId("test-step-result-container").textContent).toContain(STEP_TEST_COPY.sentForRealNote);
    expect(screen.queryByTestId("test-step-not-sent")).toBeNull();
  });

  test("a brick step has no send note and keeps the plain Test step label", () => {
    signIn("owner", { selection: { kind: "node", id: "send", workflowId: "wf_alert" } });
    mockFetch(() => null);
    render(<WorkflowsPage workflowId={null} />);
    fireEvent.click(screen.getByRole("tab", { name: "Test" }));
    expect(screen.queryByTestId("test-step-sends-for-real")).toBeNull();
    expect(screen.getByTestId("run-test-step-button").textContent).toContain(STEP_TEST_COPY.run);
  });

  test("the trigger's sample is the workflow's sample payload; a last-run result goes stale once the step's settings change", async () => {
    signIn("owner", { selection: { kind: "node", id: "trig", workflowId: "wf_alert" } });
    mockFetch((url, method) => (url.endsWith("/workflows/wf_alert/runs") && method === "POST" ? json(testRunResponse()) : null));
    render(<WorkflowsPage workflowId={null} />);
    fireEvent.click(screen.getByRole("tab", { name: "Test" }));
    fireEvent.change(screen.getByTestId("test-step-input-editor"), { target: { value: '{"balance":7}' } });
    expect(useStudioStore.getState().testPayloadByWorkflow.wf_alert).toBe('{"balance":7}');
    fireEvent.click(screen.getByTestId("workflow-test-button"));
    expect((within(await screen.findByTestId("workflow-test")).getByTestId("workflow-test-payload") as HTMLTextAreaElement).value).toBe('{"balance":7}');
    fireEvent.click(screen.getByTestId("workflow-test-run"));
    await waitFor(() => expect(screen.getByTestId("workflow-test-result")).toBeTruthy());

    act(() => useStudioStore.getState().selectItem({ kind: "node", id: "check", workflowId: "wf_alert" }));
    fireEvent.click(await screen.findByRole("tab", { name: "Test" }));
    expect(screen.getByTestId("test-step-result-container").textContent).toContain(STEP_TEST_COPY.fromRun);
    expect(screen.queryByTestId("test-step-stale")).toBeNull();
    act(() =>
      useStudioStore.setState((prev) => {
        const next = structuredClone(prev.projectState!);
        next.workflows[0]!.nodes[1]!.data = { field: "balance", operator: "lt", value: 10 };
        return { projectState: next };
      }),
    );
    expect(screen.getByTestId("test-step-stale").textContent).toBe(STEP_TEST_COPY.stale);
  });

  test("a refused test run says so through the copy, not the raw code", async () => {
    signIn("owner", { selection: { kind: "workflow", id: "wf_alert" } });
    mockFetch((url, method) =>
      url.endsWith("/workflows/wf_alert/runs") && method === "POST" ? json({ error: { code: "REHEARSAL_FORBIDDEN_IN_PRODUCTION", message: "no" } }, 403) : null,
    );
    render(<WorkflowsPage workflowId={null} />);
    fireEvent.click(screen.getByTestId("workflow-test-button"));
    fireEvent.click(within(await screen.findByTestId("workflow-test")).getByTestId("workflow-test-run"));
    const error = await screen.findByTestId("workflow-test-request-error");
    expect(error.textContent).toContain("Test steps can't run in production.");
    expect(error.querySelector("p")?.textContent).not.toContain("REHEARSAL_FORBIDDEN_IN_PRODUCTION");
  });

  test("bad JSON keeps Test step and Run test disabled with the reason", async () => {
    signIn("owner", { selection: { kind: "node", id: "trig", workflowId: "wf_alert" } });
    mockFetch(() => null);
    render(<WorkflowsPage workflowId={null} />);
    fireEvent.click(screen.getByRole("tab", { name: "Test" }));
    fireEvent.change(screen.getByTestId("test-step-input-editor"), { target: { value: "{nope" } });
    expect(screen.getByTestId("run-test-step-button").getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByTestId("inspector-test-step-panel").textContent).toContain(STEP_TEST_COPY.fixJson);

    fireEvent.click(screen.getByTestId("workflow-test-button"));
    const popover = await screen.findByTestId("workflow-test");
    fireEvent.change(within(popover).getByTestId("workflow-test-payload"), { target: { value: "[" } });
    expect(within(popover).getByTestId("workflow-test-run").getAttribute("aria-disabled")).toBe("true");
    expect(popover.textContent).toContain(WORKFLOW_TEST_COPY.fixJson);
  });

  test("a viewer can't test: Test and Test step are disabled with the reason", () => {
    signIn("viewer", { selection: { kind: "node", id: "check", workflowId: "wf_alert" } });
    mockFetch(() => null);
    render(<WorkflowsPage workflowId={null} />);
    expect(screen.getByTestId("workflow-test-button").getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(screen.getByRole("tab", { name: "Test" }));
    expect(screen.getByTestId("run-test-step-button").getAttribute("aria-disabled")).toBe("true");
  });

  test("a replayed test run offers no rerun (with the reason) and no pin of a dry output", () => {
    const nodeMap = Object.fromEntries(
      ["trig", "check", "send"].map((id) => [
        id,
        {
          runId: "run_test_1",
          workflowId: "wf_alert",
          revision: 4,
          nodeId: id,
          status: "succeeded",
          durationMs: 3,
          retries: 0,
          inputPreview: "{}",
          outputPreview: JSON.stringify(id === "send" ? DRY : { out: { balance: 20 } }),
          timestamp: "2026-12-08T10:00:00.000Z",
        },
      ]),
    );
    signIn("owner", {
      selection: { kind: "node", id: "send", workflowId: "wf_alert" },
      activeReplayRun: {
        run: {
          runId: "run_test_1",
          workflowId: "wf_alert",
          revision: 4,
          triggerType: "test",
          workspaceId: "ws_1",
          status: "succeeded",
          durationMs: 14,
          retries: 0,
          startedAt: "2026-12-08T10:00:00.000Z",
          endedAt: "2026-12-08T10:00:00.014Z",
          failedNodeId: null,
          stepCount: 3,
        },
        stepEvents: [],
        nodeMap,
        currentRevision: 4,
        historicalRevision: 4,
        isHistoricalRevision: false,
        historicalState: structuredClone(BLUEPRINT),
        historicalWorkflow: structuredClone(BLUEPRINT.workflows[0]),
      },
    });
    mockFetch(() => null);
    render(<WorkflowsPage workflowId={null} />);
    // A replay opens on Test.
    const panel = screen.getByTestId("inspector-run-replay-panel");
    expect(within(panel).getByTestId("replay-node-not-sent")).toBeTruthy();
    expect(within(panel).queryByTestId("pin-node-output-button")).toBeNull();
    const rerun = within(panel).getByTestId("rerun-from-node-button");
    expect(rerun.getAttribute("aria-disabled")).toBe("true");
    expect(panel.textContent).toContain(STEP_TEST_COPY.replay.testRun);
    expect(screen.getByTestId("node-test-mark-send").getAttribute("data-mark")).toBe("not_sent");
    // Header Test waits for the replay to end.
    expect(screen.getByTestId("workflow-test-button").getAttribute("aria-disabled")).toBe("true");
  });

  test("a pin the server refuses is taken back and its reason comes from the copy", async () => {
    signIn("owner");
    mockFetch((url, method) => (url.endsWith("/pin") && method === "PUT" ? json({ error: { code: "DRY_OUTPUT_NOT_PINNABLE", message: "dry" } }, 422) : null));
    const res = await useStudioStore.getState().pinNodeOutput("wf_alert", "send", DRY);
    expect(res).toEqual({ ok: false, error: "dry", code: "DRY_OUTPUT_NOT_PINNABLE" });
    expect(useStudioStore.getState().pinnedOutputsByWorkflow.wf_alert?.send).toBeUndefined();
    expect(useStudioStore.getState().pinnedStepOutputs.send).toBeUndefined();
  });

  test("a pin that fails without an answer (offline) is taken back too, and an earlier pin of the step stays", async () => {
    const earlier = { workflowId: "wf_alert", nodeId: "check", output: { out: { balance: 9 } }, pinnedAt: "2026-12-07T10:00:00.000Z", pinnedBy: "u_priya" };
    signIn("owner", { pinnedOutputsByWorkflow: { wf_alert: { check: earlier } }, pinnedStepOutputs: { "wf_alert:check": { out: { balance: 9 } } } });
    globalThis.fetch = vi.fn().mockRejectedValue(new TypeError("Failed to fetch")) as unknown as typeof fetch;
    const res = await useStudioStore.getState().pinNodeOutput("wf_alert", "check", { out: { balance: 20 } });
    expect(res.ok).toBe(false);
    expect(useStudioStore.getState().pinnedOutputsByWorkflow.wf_alert?.check).toEqual(earlier);
    expect(useStudioStore.getState().pinnedStepOutputs["wf_alert:check"]).toEqual({ out: { balance: 9 } });
  });

  test("a step test sends only this workflow's earlier outputs, never a dry one", async () => {
    const real = (output: unknown) => ({
      ok: true,
      runId: "r",
      workflowId: "wf_alert",
      revision: 4,
      nodeId: "x",
      nodeType: "t",
      status: "succeeded",
      durationMs: 1,
      inputPreview: "{}",
      outputPreview: "{}",
      output,
    });
    signIn("owner", {
      stepTestResults: {
        "wf_alert:trig": real({ out: { balance: 20 } }),
        "wf_alert:send": real(DRY),
        "wf_other:check": real({ out: { other: true } }),
      },
      pinnedOutputsByWorkflow: { wf_other: { trig: { workflowId: "wf_other", nodeId: "trig", output: { out: { other: 1 } }, pinnedAt: "x", pinnedBy: "u" } } },
      pinnedStepOutputs: { check: { out: { flat: true } } },
    });
    mockFetch((url) => (url.endsWith("/test-step") ? json(real({ out: {} })) : null));
    await useStudioStore
      .getState()
      .runTestStep("wf_alert", "check", { nodeType: "core.if", config: {}, input: {}, upstreamSteps: { send: DRY.out, trig: { out: { balance: 20 } } } });
    const call = requests.find((r) => r.url.endsWith("/test-step"));
    expect(call?.body).toMatchObject({ upstreamSteps: { trig: { out: { balance: 20 } } } });
    expect(Object.keys((call!.body as { upstreamSteps: object }).upstreamSteps)).toEqual(["trig"]);
  });

  test("test results, samples and last runs belong to their project: another project with the same workflow id starts empty", () => {
    signIn("owner", {
      projects: [
        { project: "acme-saas", revision: 4 },
        { project: "beta-saas", revision: 1 },
      ],
    });
    act(() => {
      useStudioStore.setState({
        stepTestResults: { "wf_alert:send": { ok: true } as never },
        lastTestRunByWorkflow: { wf_alert: testRunResponse() as never },
        testPayloadByWorkflow: { wf_alert: '{"balance":20}' },
        testRunSettingsByWorkflow: { wf_alert: { send: "{}" } },
      });
    });
    mockFetch(() => null);
    act(() => useStudioStore.getState().selectProject("beta-saas"));
    const s = useStudioStore.getState();
    expect(s.stepTestResults).toEqual({});
    expect(s.lastTestRunByWorkflow).toEqual({});
    expect(s.testPayloadByWorkflow).toEqual({});
    expect(s.testRunSettingsByWorkflow).toEqual({});
  });
});
