import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Outlet, RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PHONE_WORKFLOWS_COPY } from "../src/copy/phone.ts";
import { stepStatuses } from "../src/data/runs.ts";
import { phonePageFor } from "../src/phone/routes.ts";
import { PhoneWorkflowsList } from "../src/phone/workflows/list.tsx";
import { branchLabel, stepTree } from "../src/phone/workflows/step-tree.ts";
import type { StepItem } from "../src/phone/workflows/step-tree.ts";
import { PhoneWorkflow } from "../src/phone/workflows/workflow.tsx";
import { useStudioStore } from "../src/store.ts";
import type { WorkflowEdge, WorkflowNode } from "../src/types.ts";

// Story 12.10: the phone's workflow pages. The step tree (the trigger, then each step's next steps in order; branches
// labelled; a step reached twice listed once), the list of workflows, and one workflow's read-only steps with the brick
// each belongs to and its status in the last run. No canvas, and no test, run, edit or rename control.

const node = (id: string, type: string, x: number, y: number, label?: string): WorkflowNode => ({
  id,
  type,
  data: {},
  position: { x, y },
  ...(label ? { label } : {}),
});
const edge = (source: string, target: string, sourceHandle = "out"): WorkflowEdge => ({
  id: `e-${source}-${target}-${sourceHandle}`,
  source,
  target,
  sourceHandle,
  targetHandle: "in",
});
/** A step row's own owner line (the first in it: a branching step's row holds its branches' rows too). */
const ownerOf = (row: HTMLElement) => row.querySelector('[data-testid="phone-workflow-step-owner"]')?.textContent;
const isTrigger = (type: string) => type.startsWith("trigger.") || type === "core.webhook";

/** The tree as indented lines, to compare at a glance. */
function lines(items: StepItem[], depth = 0): string[] {
  const pad = "  ".repeat(depth);
  return items.flatMap((item) =>
    item.kind === "joins"
      ? [`${pad}-> ${item.node.id}`]
      : [`${pad}${item.node.id}`, ...item.branches.flatMap((b) => [`${pad}  [${b.label}]`, ...lines(b.steps, depth + 2)])],
  );
}

describe("the step tree", () => {
  it("reads from the trigger, step after step, whatever order the blueprint lists them in", () => {
    const tree = stepTree(
      {
        nodes: [node("c", "core.x", 900, 0), node("t", "trigger.manual", 0, 0), node("b", "core.x", 600, 0), node("a", "core.x", 300, 0)],
        edges: [edge("a", "b"), edge("t", "a"), edge("b", "c")],
      },
      isTrigger,
    );
    expect(lines(tree.steps)).toEqual(["t", "a", "b", "c"]);
    expect(tree.unconnected).toEqual([]);
  });

  it("indents an If's branches under If yes and If no; the steps after the If go on at its level; a meeting step is listed once", () => {
    const tree = stepTree(
      {
        nodes: [
          node("t", "trigger.manual", 0, 0),
          node("if", "core.if", 300, 0),
          node("yes", "core.x", 600, -100),
          node("no", "core.x", 600, 100),
          node("join", "core.x", 900, 0),
          node("after", "core.x", 600, 300),
        ],
        edges: [edge("t", "if"), edge("if", "no", "false"), edge("if", "yes", "true"), edge("yes", "join"), edge("no", "join"), edge("if", "after")],
      },
      isTrigger,
    );
    expect(lines(tree.steps)).toEqual(["t", "if", "  [If yes]", "    yes", "    join", "  [If no]", "    no", "    -> join", "after"]);
  });

  it("names a Switch's cases and its default; any other named output by its label", () => {
    expect(branchLabel("refund", "core.switch")).toBe("Case refund");
    expect(branchLabel("default", "core.switch")).toBe("Otherwise");
    expect(branchLabel("true", "core.if", "True")).toBe("If yes");
    expect(branchLabel("error", "int:stripe.charge", "Error")).toBe("When error");
  });

  it("starts nothing leads to come after the trigger's steps; a loop with no way in is not connected", () => {
    const tree = stepTree(
      {
        nodes: [
          node("t", "trigger.manual", 0, 0),
          node("a", "core.x", 300, 0),
          node("lone", "core.x", 0, 400),
          node("l1", "core.x", 0, 800),
          node("l2", "core.x", 300, 800),
        ],
        edges: [edge("t", "a"), edge("l1", "l2"), edge("l2", "l1")],
      },
      isTrigger,
    );
    expect(lines(tree.steps)).toEqual(["t", "a", "lone"]);
    expect(lines(tree.unconnected)).toEqual(["l1", "l2", "-> l1"]);
  });

  it("a step's status in a run is the last event recorded for it", () => {
    const event = (nodeId: string, status: string, cursor: number) => ({ nodeId, status, cursor, createdAt: "" }) as never;
    expect(stepStatuses([event("a", "running", 1), event("b", "failed", 3), event("a", "succeeded", 2)])).toEqual({ a: "succeeded", b: "failed" });
  });
});

const WORKFLOWS = [
  {
    id: "wf-refunds",
    name: "Refund Review",
    trigger: { kind: "webhook", path: "/hooks/refund" },
    nodes: [
      node("n-trigger", "core.webhook", 0, 0, "Refund requested"),
      node("n-if", "core.if", 300, 0, "Over the limit?"),
      node("n-notify", "in-app-notifications.send", 600, -100, "Ask finance"),
      node("n-record", "dynamic-entities.create_record", 600, 100, "Log the refund"),
    ],
    edges: [edge("n-trigger", "n-if"), edge("n-if", "n-notify", "true"), edge("n-if", "n-record", "false")],
  },
  { id: "wf-empty", name: "Draft", nodes: [], edges: [] },
];

interface Api {
  runs?: unknown[];
  steps?: unknown[];
}

let calls: string[] = [];

function mockApi(api: Api = {}) {
  calls = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    calls.push(url);
    if (/\/runs\/[^/?]+/.test(url)) return Response.json({ stepEvents: api.steps ?? [] });
    if (url.includes("/runs")) return Response.json({ runs: api.runs ?? [], hasMore: false });
    return Response.json({});
  });
}

function renderAt(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={client}>
        <Outlet />
      </QueryClientProvider>
    ),
  });
  const list = createRoute({ getParentRoute: () => root, path: "/p/$project/workflows", component: () => <PhoneWorkflowsList project="acme" /> });
  const one = createRoute({ getParentRoute: () => root, path: "/p/$project/workflows/$workflowId", component: () => <PhoneWorkflow project="acme" /> });
  const router = createRouter({ routeTree: root.addChildren([list, one]), history: createMemoryHistory({ initialEntries: [path] }) });
  render(<RouterProvider router={router as never} />);
  return { router };
}

function loadProject(workflows: unknown[] = WORKFLOWS) {
  useStudioStore.setState({
    projectState: { project: "acme", bricks: [{ id: "in-app-notifications" }, { id: "dynamic-entities" }], entities: [], workflows } as never,
  });
}

beforeEach(() => {
  useStudioStore.setState({ user: { id: "usr_1", name: "Alice", email: "alice@example.com" } } as never);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useStudioStore.setState({ user: null, projectState: null } as never);
});

describe("the phone workflow pages", () => {
  it("are registered for the Workflows routes", () => {
    expect(phonePageFor("/p/$project/workflows")).toBe(PhoneWorkflowsList);
    expect(phonePageFor("/p/$project/workflows/$workflowId")).toBe(PhoneWorkflow);
  });

  it("the list: each workflow a link with its trigger and step count; loading until the blueprint is in", async () => {
    mockApi();
    renderAt("/p/acme/workflows");
    expect(await screen.findByRole("status", { name: PHONE_WORKFLOWS_COPY.loading })).toBeTruthy();
    loadProject();
    await waitFor(() => expect(screen.getAllByTestId("phone-workflows-row")).toHaveLength(2));
    const [first] = screen.getAllByTestId("phone-workflows-row");
    expect(first!.getAttribute("href")).toBe("/p/acme/workflows/wf-refunds");
    expect(first!.textContent).toContain("Refund Review");
    expect(first!.textContent).toContain("Webhook trigger");
    expect(first!.textContent).toContain("4 steps");
    expect(screen.queryAllByRole("button")).toEqual([]);
  });

  it("an empty project says workflows are built on a computer", async () => {
    mockApi();
    loadProject([]);
    renderAt("/p/acme/workflows");
    expect((await screen.findByTestId("phone-workflows-empty")).textContent).toContain(PHONE_WORKFLOWS_COPY.emptyTitle);
  });

  it("one workflow: the trigger and steps in order with their brick, the branch labelled, the last run's statuses; read-only", async () => {
    mockApi({
      runs: [{ runId: "run_1", workflowId: "wf-refunds", status: "failed", startedAt: new Date().toISOString(), triggerType: "webhook" }],
      steps: [
        { nodeId: "n-trigger", status: "succeeded", cursor: 1, createdAt: "" },
        { nodeId: "n-if", status: "succeeded", cursor: 2, createdAt: "" },
        { nodeId: "n-notify", status: "failed", cursor: 3, createdAt: "" },
      ],
    });
    loadProject();
    renderAt("/p/acme/workflows/wf-refunds");
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("Refund Review");
    const steps = screen.getAllByTestId("phone-workflow-step");
    expect(steps.map((s) => s.getAttribute("data-step-id"))).toEqual(["n-trigger", "n-if", "n-notify", "n-record"]);
    expect(ownerOf(steps[0]!)).toMatch(/^Trigger · /);
    expect(ownerOf(steps[1]!)).toBe(PHONE_WORKFLOWS_COPY.builtIn);
    expect(ownerOf(steps[2]!)).not.toBe(PHONE_WORKFLOWS_COPY.builtIn);
    expect(screen.getAllByTestId("phone-workflow-branch-label").map((l) => l.textContent)).toEqual(["If yes", "If no"]);
    expect(within(screen.getAllByTestId("phone-workflow-branch")[0]!).getByTestId("phone-workflow-step-name").textContent).toBe("Ask finance");
    await waitFor(() => expect(screen.getAllByTestId("phone-workflow-step-status")).toHaveLength(3));
    expect(within(steps[2]!).getByTestId("phone-workflow-step-status").getAttribute("data-status")).toBe("failed");
    expect(within(steps[3]!).queryByTestId("phone-workflow-step-status")).toBeNull();
    expect(screen.getByTestId("phone-workflow-last-run").textContent).toContain("Failed");
    // Read-only: no test, run, edit or rename control, and no canvas.
    expect(screen.queryAllByRole("button")).toEqual([]);
    expect(screen.queryAllByRole("textbox")).toEqual([]);
    expect(document.querySelector(".react-flow")).toBeNull();
    expect(screen.getByTestId("phone-workflow-read-only").textContent).toBe(PHONE_WORKFLOWS_COPY.readOnly);
    expect(screen.getByTestId("phone-workflow-back").getAttribute("href")).toBe("/p/acme/workflows");
  });

  it("no runs yet says so, and no step has a status", async () => {
    mockApi({ runs: [] });
    loadProject();
    renderAt("/p/acme/workflows/wf-refunds");
    await waitFor(() => expect(screen.getByText(PHONE_WORKFLOWS_COPY.noRuns("Preview"))).toBeTruthy());
    expect(screen.queryAllByTestId("phone-workflow-step-status")).toEqual([]);
    expect(calls.some((u) => /\/runs\/[^/?]+/.test(u))).toBe(false);
  });

  it("a workflow that no longer exists says so; one with no steps says that", async () => {
    mockApi();
    loadProject();
    renderAt("/p/acme/workflows/wf-gone");
    expect((await screen.findByTestId("phone-workflow-missing")).textContent).toContain(PHONE_WORKFLOWS_COPY.missingTitle);
    cleanup();
    renderAt("/p/acme/workflows/wf-empty");
    expect((await screen.findByTestId("phone-workflow-steps")).textContent).toContain(PHONE_WORKFLOWS_COPY.noSteps);
  });
});
