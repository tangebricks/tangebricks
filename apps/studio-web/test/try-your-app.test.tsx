// Story 8.11: Try your app. The sandbox deploy's real steps (8.10's frames and lastDeploy) on Overview, resumed on return,
// ending with the app's data address and a copyable sample request that Send request runs; a failure says what, why and
// a fix; only measured times are stated.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory, createRootRoute, createRouter } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SandboxLastDeployPayload } from "../src/api.ts";
import { applySandboxDeployFrame, invalidateSandboxOnFrame, mergeLastDeploy, nextLastDeploy, sandboxKey } from "../src/data/sandbox.ts";
import { OverviewPage } from "../src/pages/overview/index.tsx";
import { deployState } from "../src/pages/overview/state.ts";
import { STOPPED_AFTER_MS, failureCopy, measured, stepCopy, tryLine, tryView } from "../src/pages/overview/try-state.ts";
import { useStudioStore } from "../src/store.ts";
import type { BlueprintState, StudioOrgRole } from "../src/types.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const T0 = Date.parse("2026-12-06T10:00:00.000Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();

const frame = (event: string, fields: Record<string, unknown> = {}, deployId = "sbxdep_0002") => ({
  type: "deploy",
  project: "acme",
  event,
  deployId,
  envName: "preview",
  targetType: "platform-sandbox",
  ...fields,
});
const started = (deployId?: string) => frame("deploy_started", { startedAt: at(0) }, deployId);
const stepStarted = (stepOrder: number, stepName: string, startMs: number, resourceName = "") =>
  frame("step_started", {
    stepOrder,
    stepName,
    startedAt: at(startMs),
    step: { stepOrder, stepName, resourceKind: "d1", resourceName, startedAt: at(startMs) },
  });
const stepDone = (stepOrder: number, stepName: string, startMs: number, endMs: number, status = "succeeded") =>
  frame("step", {
    stepOrder,
    stepName,
    startedAt: at(startMs),
    finishedAt: at(endMs),
    durationMs: endMs - startMs,
    step: {
      stepOrder,
      stepName,
      resourceKind: "d1",
      resourceName: "",
      action: "create",
      status,
      summary: "done",
      startedAt: at(startMs),
      finishedAt: at(endMs),
      durationMs: endMs - startMs,
    },
  });
const finished = (durationMs: number) => frame("deploy_finished", { startedAt: at(0), finishedAt: at(durationMs), durationMs, stepCount: 2 });

function replay(frames: Array<Record<string, unknown>>, from: SandboxLastDeployPayload | null = null): SandboxLastDeployPayload | null {
  return frames.reduce<SandboxLastDeployPayload | null>((current, f) => nextLastDeploy(current, f) ?? current, from);
}

describe("the sandbox entry follows a deploy's frames", () => {
  it("builds the latest deploy from its frames, in order, with the measured times", () => {
    const deploy = replay([
      started(),
      stepStarted(1, "build", 0),
      stepDone(1, "build", 0, 213),
      stepStarted(2, "d1_database", 213),
      stepDone(2, "d1_database", 213, 213),
      finished(2396),
    ]);
    expect(deploy).toMatchObject({ deployId: "sbxdep_0002", status: "succeeded", durationMs: 2396 });
    expect(deploy?.steps.map((s) => [s.stepOrder, s.stepName, s.status, s.durationMs])).toEqual([
      [1, "build", "succeeded", 213],
      [2, "d1_database", "succeeded", 0],
    ]);
  });

  it("marks the failed step and keeps the failure's code; an older deploy's frame changes nothing", () => {
    const failed = replay([
      started(),
      stepStarted(1, "build", 0),
      frame("deploy_failed", { stepOrder: 1, failedAt: at(40), durationMs: 40, error: { code: "DEPLOY_FAILED" } }),
    ]);
    expect(failed).toMatchObject({ status: "failed", errorCode: "DEPLOY_FAILED", durationMs: 40 });
    expect(failed?.steps[0]?.status).toBe("failed");
    expect(nextLastDeploy(failed, started("sbxdep_0001"))).toBeNull();
    // A newer deploy replaces the record.
    expect(nextLastDeploy(failed, started("sbxdep_0003"))).toMatchObject({ deployId: "sbxdep_0003", status: "running", steps: [] });
  });

  it("patches the cached entry from the socket, ignores other frames, and does not re-read on a sandbox deploy's start", () => {
    const client = new QueryClient();
    client.setQueryData(sandboxKey("acme"), { project: "acme", orgId: "org_1", sandbox: null, lastDeploy: null });
    applySandboxDeployFrame(client, "acme", started());
    applySandboxDeployFrame(client, "acme", stepStarted(1, "build", 0));
    applySandboxDeployFrame(client, "acme", { type: "deploy", event: "step", deployId: "dep_byoc", targetType: "byoc", stepOrder: 9 });
    applySandboxDeployFrame(client, "acme", { type: "revision", revision: 4 });
    const data = client.getQueryData<{ lastDeploy: SandboxLastDeployPayload }>(sandboxKey("acme"));
    expect(data?.lastDeploy.steps.map((s) => [s.stepName, s.status])).toEqual([["build", "running"]]);
    expect(data?.lastDeploy.status).toBe("running");

    invalidateSandboxOnFrame(client, "acme", started());
    expect(client.getQueryState(sandboxKey("acme"))?.isInvalidated).toBe(false);
    invalidateSandboxOnFrame(client, "acme", finished(10));
    expect(client.getQueryState(sandboxKey("acme"))?.isInvalidated).toBe(true);
  });
});

const running = (steps: SandboxLastDeployPayload["steps"], startedAt = at(0)): SandboxLastDeployPayload => ({
  deployId: "sbxdep_0002",
  status: "running",
  startedAt,
  finishedAt: null,
  failedAt: null,
  durationMs: null,
  errorCode: null,
  steps,
});
const row = (stepOrder: number, stepName: string, status: string, startMs: number, durationMs: number | null = null) => ({
  stepOrder,
  stepName,
  resourceKind: "d1",
  resourceName: stepName === "d1_migrations" ? "0001_init.sql" : "",
  action: status === "running" ? "pending" : "create",
  status,
  summary: "",
  startedAt: at(startMs),
  finishedAt: durationMs === null ? null : at(startMs + durationMs),
  durationMs,
});

describe("the sandbox summary's revision", () => {
  it("reads studio-api's deployedRev, so a running sandbox's revision is known (it was read as unknown before)", () => {
    const state = deployState([], { status: "active", deployedRev: 3 } as never, true);
    expect(state.live).toEqual({ env: "sandbox", revision: 3 });
    expect(state.liveUnknown).toBe(false);
  });
});

describe("where Try your app stands", () => {
  it("is starting while this tab's request is open and no new deploy reported, then running with each step's time", () => {
    const older = { ...running([]), deployId: "sbxdep_0001", status: "succeeded" as const, durationMs: 2400 };
    expect(tryView(older, { pending: true, error: null, previousDeployId: "sbxdep_0001" }, T0)?.phase).toBe("starting");
    const view = tryView(
      running([row(1, "build", "succeeded", 0, 213), row(2, "d1_migrations", "running", 213)]),
      { pending: true, error: null, previousDeployId: "sbxdep_0001" },
      T0 + 1213,
    );
    expect(view?.phase).toBe("running");
    expect(view?.steps).toEqual([
      { id: "1", title: "Build your app", sentence: "Your app is built.", state: "done", elapsedMs: 213 },
      { id: "2", title: "Set up the database", sentence: "Studio applies 0001_init.sql to the database.", state: "running", elapsedMs: 1000 },
    ]);
  });

  it("is done with the measured total, failed with the failed step and its code, refused when nothing started", () => {
    const done = tryView({ ...running([row(1, "build", "skipped", 0, 80)]), status: "succeeded", durationMs: 2109 }, null, T0);
    expect(done).toMatchObject({ phase: "done", durationMs: 2109 });
    expect(done?.steps[0]?.sentence).toBe("Nothing changed since the last build, so Studio used it again.");
    expect(tryLine(done!, null)).toBe("Your app is running in the sandbox. Done in 2.1 seconds.");

    const failed = tryView(
      {
        ...running([row(1, "build", "succeeded", 0, 10), row(2, "worker_bundle", "failed", 10)]),
        status: "failed",
        failedAt: at(60),
        errorCode: "SANDBOX_QUOTA_EXCEEDED",
      },
      null,
      T0,
    );
    expect(failed).toMatchObject({ phase: "failed", failedStep: "Start your app", errorCode: "SANDBOX_QUOTA_EXCEEDED" });
    expect(failed?.steps[1]).toMatchObject({ state: "failed", sentence: "Start your app didn't finish.", elapsedMs: 50 });

    const refused = tryView(null, { pending: false, error: { code: "SANDBOX_LIVE_PAYMENTS_BLOCKED" }, previousDeployId: null }, T0);
    expect(refused).toMatchObject({ phase: "refused", steps: [], errorCode: "SANDBOX_LIVE_PAYMENTS_BLOCKED" });

    // A usage limit (story 16.7) says itself how many and what to do, so its own words are shown.
    const message = "You have 2 running sandboxes, and this Studio allows 2 for each person. Wait until one ends.";
    const limited = tryView(null, { pending: false, error: { code: "USAGE_LIMIT_REACHED", message }, previousDeployId: null }, T0);
    expect(failureCopy(limited!.errorCode, limited!.message)).toMatchObject({ why: message, fix: "retry" });
  });

  it("reads a running deploy with no activity for two minutes as stopped, and shows nothing with no deploy", () => {
    const stale = running([row(1, "build", "running", 0)]);
    expect(tryView(stale, null, T0 + STOPPED_AFTER_MS - 1)?.phase).toBe("running");
    const stopped = tryView(stale, null, T0 + STOPPED_AFTER_MS + 1);
    expect(stopped?.phase).toBe("stopped");
    expect(stopped?.steps[0]?.state).toBe("failed");
    expect(tryView(null, null, T0)).toBeNull();
  });

  it("words steps it has copy for and ones it doesn't, and times only from measurements", () => {
    expect(stepCopy({ stepName: "data_schema", resourceName: "", status: "skipped", summary: "" }).sentence).toBe(
      "Your app declares no data tables, so there was nothing to add.",
    );
    expect(stepCopy({ stepName: "cron_triggers", resourceName: "", status: "succeeded", summary: "Set 2 schedules" })).toEqual({
      title: "Cron triggers",
      sentence: "Set 2 schedules",
    });
    // Story 8.12: the sample data step says the server's own sentence once it ends, and its own copy otherwise.
    expect(stepCopy({ stepName: "sample_data", resourceName: "ai-credits-saas", status: "running", summary: "" })).toEqual({
      title: "Add sample data",
      sentence: "Studio adds the template's sample rows to your app's data.",
    });
    expect(stepCopy({ stepName: "sample_data", resourceName: "", status: "succeeded", summary: "Added 6 sample rows to sample_usage_entries." }).sentence).toBe(
      "Added 6 sample rows to sample_usage_entries.",
    );
    expect(
      stepCopy({
        stepName: "sample_data",
        resourceName: "",
        status: "skipped",
        summary: "The sample rows were added on the first deploy, so your data is left as it is.",
      }).sentence,
    ).toBe("The sample rows were added on the first deploy, so your data is left as it is.");
    expect(stepCopy({ stepName: "sample_data", resourceName: "", status: "skipped", summary: " " }).sentence).toBe("No sample rows were added.");
    expect(stepCopy({ stepName: "sample_data", resourceName: "", status: "failed", summary: "" }).sentence).toBe("Add sample data didn't finish.");
    expect(measured(0)).toBe("0 seconds");
    expect(measured(2396)).toBe("2.4 seconds");
    expect(measured(1000)).toBe("1 second");
    expect(measured(65_000)).toBe("1 minute 5 seconds");
    expect(tryLine({ phase: "starting", steps: [], durationMs: null, errorCode: null, failedStep: null }, 2396)).toBe(
      "Starting the sandbox. Your last try took 2.4 seconds.",
    );
    expect(tryLine({ phase: "starting", steps: [], durationMs: null, errorCode: null, failedStep: null }, null)).toBe("Starting the sandbox.");
  });

  it("offers Connections for live payment keys and Try again otherwise, with the code for Details", () => {
    expect(failureCopy("SANDBOX_LIVE_PAYMENTS_BLOCKED")).toMatchObject({
      fix: "connections",
      fixLabel: "Open Connections",
      details: "SANDBOX_LIVE_PAYMENTS_BLOCKED",
    });
    const generic = failureCopy("SOMETHING_NEW");
    expect(generic).toMatchObject({ fix: "retry", fixLabel: "Try again", details: "SOMETHING_NEW" });
    expect(generic.why).not.toContain("SOMETHING_NEW");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The page.

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const blueprint = {
  schemaVersion: 2,
  project: "acme",
  identity: "stub",
  bricks: [{ id: "credit-wallet", config: {} }],
  entities: [{ name: "sample_usage_entries", fields: [] }],
  workflows: [],
  secretRefs: [],
} as unknown as BlueprintState;

interface Api {
  lastDeploy?: SandboxLastDeployPayload | null;
  sandbox?: unknown;
  environments?: unknown[];
  /** The deploy request's answer; it waits for `deployGate` first. */
  deploy?: Response;
  deployGate?: Promise<void>;
  /** The sandbox read waits for this first. */
  sandboxGate?: Promise<void>;
  /** The entities the sample request can read (GET .../sandbox/app/data). */
  tables?: string[];
  /** The sample request's answer. */
  sample?: Response;
}

function mockApi(api: Api = {}) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.includes("/sandbox/deploy")) {
      if (api.deployGate) await api.deployGate;
      return api.deploy ?? json({ ok: true, deployId: "sbxdep_0002", revision: 3 });
    }
    if (url.includes("/sandbox/app/data/")) return api.sample ?? json({ ok: true, table: "ent_sample_usage_entries", rows: [], truncated: false });
    if (url.includes("/sandbox/app/data"))
      return json({ ok: true, tables: (api.tables ?? ["sample_usage_entries"]).map((entity) => ({ entity, table: `ent_${entity}` })) });
    if (url.includes("/environments")) return json({ environments: api.environments ?? [], sandbox: api.sandbox ?? null });
    if (url.includes("/sandbox")) {
      if (api.sandboxGate) await api.sandboxGate;
      return json({ sandbox: api.sandbox ?? null, lastDeploy: api.lastDeploy ?? null });
    }
    if (url.includes("/proposals")) return json({ proposals: [] });
    if (url.includes("/approvals")) return json({ approvals: [] });
    if (url.includes("/revisions")) return json({ revisions: [], hasMore: false });
    void init;
    return json({});
  });
}

const deployCalls = (spy: ReturnType<typeof mockApi>) => spy.mock.calls.filter((c) => String(c[0]).includes("/sandbox/deploy")).length;

function signInAs(role: StudioOrgRole) {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "a@example.com", name: "A" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
    activeProjectId: "acme",
    projectState: blueprint,
    currentRevision: 3,
    readiness: { ready: true, needs: [] },
  });
}

function renderPage(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  const rootRoute = createRootRoute({
    component: () => (
      <QueryClientProvider client={client}>
        <OverviewPage project="acme" />
      </QueryClientProvider>
    ),
  });
  const router = createRouter({ routeTree: rootRoute, history: createMemoryHistory({ initialEntries: ["/p/acme/overview"] }) });
  const view = render(<RouterProvider router={router as never} />);
  return { client, router, view };
}

const section = () => screen.getByTestId("overview-try");
const phaseOf = () => screen.queryByTestId("overview-try")?.getAttribute("data-phase") ?? null;
const nextActionOf = () => screen.getByTestId("overview-status").getAttribute("data-next-action");

describe("Try your app on Overview", () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = function scrollIntoView() {};
  });

  it("starts the sandbox deploy in place, shows each step as its frames arrive, and ends with a sample request that Send request runs", async () => {
    signInAs("owner");
    let open!: () => void;
    const spy = mockApi({ deployGate: new Promise<void>((resolve) => (open = resolve)) });
    const { client } = renderPage();
    await waitFor(() => expect(nextActionOf()).toBe("try"));
    expect(screen.queryByTestId("overview-try")).toBeNull();

    fireEvent.click(screen.getByTestId("overview-next-action"));
    await waitFor(() => expect(phaseOf()).toBe("starting"));
    expect(deployCalls(spy)).toBe(1);
    expect(within(section()).getByTestId("try-line").textContent).toBe("Starting the sandbox.");
    expect(document.activeElement?.id).toBe("overview-try-title");
    // While it runs, the action can't start a second one.
    expect(screen.getByTestId("overview-next-action").getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(screen.getByTestId("overview-next-action"));
    expect(deployCalls(spy)).toBe(1);

    act(() => {
      for (const f of [started(), stepStarted(1, "build", 0), stepDone(1, "build", 0, 213), stepStarted(2, "data_schema", 213)])
        applySandboxDeployFrame(client, "acme", f);
    });
    await waitFor(() => expect(phaseOf()).toBe("running"));
    const items = within(section()).getAllByRole("listitem");
    expect(items.map((li) => li.getAttribute("data-state"))).toEqual(["done", "running"]);
    expect(items[0]?.textContent).toContain("Build your app");
    expect(items[0]?.textContent).toContain("0:00");
    expect(screen.getByTestId("overview-try-announcer").textContent).toContain("Now: Add your data tables.");

    act(() => {
      applySandboxDeployFrame(client, "acme", stepDone(2, "data_schema", 213, 280));
      applySandboxDeployFrame(client, "acme", finished(2396));
    });
    spy.mockClear();
    mockApi({
      lastDeploy: replay([
        started(),
        stepStarted(1, "build", 0),
        stepDone(1, "build", 0, 213),
        stepStarted(2, "data_schema", 213),
        stepDone(2, "data_schema", 213, 280),
        finished(2396),
      ]),
      sandbox: { sandboxId: "sbx-acme", status: "active", revision: 3 },
    });
    open();
    await waitFor(() => expect(phaseOf()).toBe("done"));
    expect(within(section()).getByTestId("try-line").textContent).toBe("Your app is running in the sandbox. Done in 2.4 seconds.");
    await waitFor(() => expect(section().querySelector('[data-slot="sample-request"]')).not.toBeNull());
    const request = section().querySelector('[data-slot="sample-request"]')?.textContent ?? "";
    expect(request).toMatch(/^GET http.*\/api\/projects\/acme\/sandbox\/app\/data\/sample_usage_entries$/);
    expect(section().textContent).toContain("Studio reads your app's sample_usage_entries table at");
    expect(section().textContent).toContain("This is a Studio address");
    fireEvent.click(within(section()).getByTestId("try-send-request"));
    await waitFor(() => expect(within(section()).getByTestId("try-response").getAttribute("data-status")).toBe("200"));
    expect(within(section()).getByTestId("try-response").textContent).toContain('"table": "ent_sample_usage_entries"');
  });

  it("resumes a deploy that is running when the page loads (a reload), without starting another", async () => {
    signInAs("owner");
    vi.useFakeTimers({ toFake: ["Date"], now: T0 + 3000 });
    const spy = mockApi({ lastDeploy: running([row(1, "build", "succeeded", 0, 213), row(2, "d1_database", "running", 213)]) });
    renderPage();
    await waitFor(() => expect(phaseOf()).toBe("running"));
    expect(
      within(section())
        .getAllByRole("listitem")
        .map((li) => li.getAttribute("data-state")),
    ).toEqual(["done", "running"]);
    expect(within(section()).getAllByRole("listitem")[1]?.textContent).toContain("0:02");
    expect(deployCalls(spy)).toBe(0);
    expect(screen.getByTestId("overview-next-action").getAttribute("aria-disabled")).toBe("true");
  });

  it("keeps the progress when the person leaves mid-deploy and comes back (the same client, frames while away)", async () => {
    signInAs("owner");
    let open!: () => void;
    mockApi({ deployGate: new Promise<void>((resolve) => (open = resolve)) });
    const first = renderPage();
    await waitFor(() => expect(nextActionOf()).toBe("try"));
    fireEvent.click(screen.getByTestId("overview-next-action"));
    await waitFor(() => expect(phaseOf()).toBe("starting"));
    first.view.unmount();

    act(() => {
      for (const f of [started(), stepStarted(1, "build", 0), stepDone(1, "build", 0, 213), stepStarted(2, "worker_bundle", 213)])
        applySandboxDeployFrame(first.client, "acme", f);
    });
    renderPage(first.client);
    await waitFor(() => expect(phaseOf()).toBe("running"));
    expect(
      within(section())
        .getAllByRole("listitem")
        .map((li) => li.textContent?.includes("Start your app") || li.textContent?.includes("Build your app")),
    ).toEqual([true, true]);
    open();
  });

  it("shows a failed try's step: what, why, a fix that tries again, and the code under Details", async () => {
    signInAs("owner");
    const spy = mockApi({
      lastDeploy: {
        ...running([row(1, "build", "succeeded", 0, 10), row(2, "worker_bundle", "failed", 10)]),
        status: "failed",
        failedAt: at(50),
        errorCode: "SANDBOX_QUOTA_EXCEEDED",
      },
    });
    renderPage();
    await waitFor(() => expect(phaseOf()).toBe("failed"));
    const failedStep = within(section()).getAllByRole("listitem")[1]!;
    expect(failedStep.getAttribute("data-state")).toBe("failed");
    expect(failedStep.textContent).toContain("Start your app didn't finish.");
    expect(failedStep.textContent).toContain("The sandbox hit one of its free limits.");
    expect(failedStep.querySelector('[data-slot="progress-details"]')?.textContent).toContain("SANDBOX_QUOTA_EXCEEDED");
    // Only a deploy that succeeded counts as tried: Try your app stays next.
    await waitFor(() => expect(nextActionOf()).toBe("try"));
    fireEvent.click(within(failedStep).getByRole("button", { name: /Try again/ }));
    await waitFor(() => expect(deployCalls(spy)).toBe(1));
  });

  it("says the deploy didn't start when the request is refused, with the code's fix (Connections for live payment keys)", async () => {
    signInAs("owner");
    mockApi({ deploy: json({ error: { code: "SANDBOX_LIVE_PAYMENTS_BLOCKED", message: "sk_live keys are blocked" } }, 403) });
    const { router } = renderPage();
    await waitFor(() => expect(nextActionOf()).toBe("try"));
    fireEvent.click(screen.getByTestId("overview-next-action"));
    await waitFor(() => expect(phaseOf()).toBe("refused"));
    const refused = within(section()).getByTestId("try-refused");
    expect(refused.textContent).toContain("The sandbox deploy didn't start.");
    expect(refused.textContent).toContain("The sandbox can't take real payments.");
    fireEvent.click(within(refused).getByRole("button", { name: /Open Connections/ }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/p/acme/connections"));
  });

  it("reads a running deploy that has not moved for two minutes on this computer's clock as stopped, offering Try again", async () => {
    signInAs("owner");
    // The server's times say the step began long ago, but this tab only just read it: it counts from now.
    vi.useFakeTimers({ toFake: ["Date"], now: T0 + 10 * STOPPED_AFTER_MS });
    mockApi({ lastDeploy: running([row(1, "build", "running", 0)]) });
    renderPage();
    await waitFor(() => expect(phaseOf()).toBe("running"));
    vi.setSystemTime(T0 + 11 * STOPPED_AFTER_MS + 5000);
    await waitFor(() => expect(phaseOf()).toBe("stopped"), { timeout: 3000 });
    expect(within(section()).getByTestId("try-line").textContent).toContain("Studio lost track of this try");
    expect(within(section()).getByRole("button", { name: /Try again/ })).toBeTruthy();
  });

  it("gives a viewer the reason instead of the action, and still shows the progress", async () => {
    signInAs("viewer");
    const spy = mockApi();
    renderPage();
    await waitFor(() => expect(nextActionOf()).toBe("try"));
    const action = screen.getByTestId("overview-next-action");
    expect(action.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(action);
    expect(deployCalls(spy)).toBe(0);
  });
});

// Review fixes (story 8.11 review).

describe("a read answered while frames arrive", () => {
  it("keeps the steps and the end the frames brought: a read of the same deploy never puts a finished step back to running", () => {
    const cached = replay([
      started(),
      stepStarted(1, "build", 0),
      stepDone(1, "build", 0, 213),
      stepStarted(2, "data_schema", 213),
      stepDone(2, "data_schema", 213, 280),
      finished(2396),
    ])!;
    // The read began before step 2 finished and answers after the frames above arrived.
    const fetched = running([row(1, "build", "succeeded", 0, 213), row(2, "data_schema", "running", 213)]);
    const merged = mergeLastDeploy(fetched, cached, T0 + 5000)!;
    expect(merged.status).toBe("succeeded");
    expect(merged.durationMs).toBe(2396);
    expect(merged.steps.map((s) => s.status)).toEqual(["succeeded", "succeeded"]);
    // A newer deploy in the cache stays; a newer one in the read replaces it; a read with nothing new keeps seenAt.
    expect(mergeLastDeploy({ ...fetched, deployId: "sbxdep_0001" }, cached, T0)).toBe(cached);
    expect(mergeLastDeploy({ ...fetched, deployId: "sbxdep_0003" }, cached, T0 + 9)).toMatchObject({ deployId: "sbxdep_0003", seenAt: T0 + 9 });
    const quiet = mergeLastDeploy(cached, { ...cached, seenAt: T0 + 1 }, T0 + 99)!;
    expect(quiet.seenAt).toBe(T0 + 1);
    expect(mergeLastDeploy(fetched, null, T0 + 7)?.seenAt).toBe(T0 + 7);
  });

  it("on the page: frames that arrive between a read's start and its answer stay", async () => {
    signInAs("owner");
    let answer!: () => void;
    mockApi({
      lastDeploy: running([row(1, "build", "succeeded", 0, 213), row(2, "data_schema", "running", 213)]),
      sandbox: { sandboxId: "sbx-acme", status: "active", deployedRev: 3 },
      sandboxGate: new Promise<void>((resolve) => (answer = resolve)),
    });
    const { client } = renderPage();
    await waitFor(() => expect(screen.getByTestId("overview-status")).toBeTruthy());
    act(() => {
      for (const f of [
        started(),
        stepStarted(1, "build", 0),
        stepDone(1, "build", 0, 213),
        stepStarted(2, "data_schema", 213),
        stepDone(2, "data_schema", 213, 280),
        finished(2396),
      ])
        applySandboxDeployFrame(client, "acme", f);
    });
    await waitFor(() => expect(phaseOf()).toBe("done"));
    answer();
    await waitFor(() => expect(client.getQueryState(sandboxKey("acme"))?.fetchStatus).toBe("idle"));
    expect(phaseOf()).toBe("done");
    expect(client.getQueryData<{ lastDeploy: SandboxLastDeployPayload }>(sandboxKey("acme"))?.lastDeploy.steps.map((s) => s.status)).toEqual([
      "succeeded",
      "succeeded",
    ]);
  });
});

describe("times on this computer's clock", () => {
  it("measures a running step and the stopped rule from when frames arrived here, whatever the server's clock says", () => {
    const HOUR = 3_600_000;
    // This computer's clock is an hour ahead of the server's.
    let deploy: SandboxLastDeployPayload | null = null;
    for (const [f, received] of [
      [started(), T0 + HOUR],
      [stepStarted(1, "build", 0), T0 + HOUR],
      [stepDone(1, "build", 0, 213), T0 + HOUR + 213],
      [stepStarted(2, "worker_bundle", 213), T0 + HOUR + 213],
    ] as const)
      deploy = nextLastDeploy(deploy, f, received) ?? deploy;
    expect(deploy?.offsetMs).toBe(HOUR);
    expect(deploy?.seenAt).toBe(T0 + HOUR + 213);
    const view = tryView(deploy, null, T0 + HOUR + 1213);
    expect(view?.phase).toBe("running");
    expect(view?.steps[1]?.elapsedMs).toBe(1000);
    expect(tryView(deploy, null, T0 + HOUR + 213 + STOPPED_AFTER_MS + 1)?.phase).toBe("stopped");

    // An hour behind: still running a second in, and stopped two minutes after the last frame arrived.
    let behind: SandboxLastDeployPayload | null = null;
    for (const f of [started(), stepStarted(1, "build", 0)]) behind = nextLastDeploy(behind, f, T0 - HOUR) ?? behind;
    expect(tryView(behind, null, T0 - HOUR + 1000)?.steps[0]?.elapsedMs).toBe(1000);
    expect(tryView(behind, null, T0 - HOUR + STOPPED_AFTER_MS + 1)?.phase).toBe("stopped");
  });
});

describe("Try your app on Overview, after review", () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = function scrollIntoView() {};
  });

  it("starts one deploy for a double click", async () => {
    signInAs("owner");
    let open!: () => void;
    const spy = mockApi({ deployGate: new Promise<void>((resolve) => (open = resolve)) });
    renderPage();
    await waitFor(() => expect(nextActionOf()).toBe("try"));
    const action = screen.getByTestId("overview-next-action");
    act(() => {
      action.click();
      action.click();
    });
    await waitFor(() => expect(phaseOf()).toBe("starting"));
    expect(deployCalls(spy)).toBe(1);
    open();
  });

  it("announces the first line from a live region that was there before the try began", async () => {
    signInAs("owner");
    let open!: () => void;
    mockApi({ deployGate: new Promise<void>((resolve) => (open = resolve)) });
    renderPage();
    await waitFor(() => expect(nextActionOf()).toBe("try"));
    const announcer = screen.getByTestId("overview-try-announcer");
    expect(announcer.getAttribute("role")).toBe("status");
    expect(announcer.getAttribute("aria-live")).toBe("polite");
    expect(announcer.textContent).toBe("");
    fireEvent.click(screen.getByTestId("overview-next-action"));
    await waitFor(() => expect(announcer.textContent).toBe("Starting the sandbox."));
    expect(screen.getByTestId("overview-try-announcer")).toBe(announcer);
    open();
  });

  it("stops the one-second clock once the try is no longer running", async () => {
    signInAs("owner");
    const realSet = globalThis.setInterval;
    const realClear = globalThis.clearInterval;
    const ticking = new Set<unknown>();
    vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms?: number) => {
      const id = realSet(fn, ms);
      if (ms === 1000) ticking.add(id);
      return id;
    }) as typeof setInterval);
    vi.spyOn(globalThis, "clearInterval").mockImplementation(((id: Parameters<typeof clearInterval>[0]) => {
      ticking.delete(id);
      realClear(id);
    }) as typeof clearInterval);
    vi.useFakeTimers({ toFake: ["Date"], now: T0 + 1000 });
    mockApi({ lastDeploy: running([row(1, "build", "running", 0)]), sandbox: { sandboxId: "sbx-acme", status: "active", deployedRev: 3 } });
    const { client } = renderPage();
    await waitFor(() => expect(phaseOf()).toBe("running"));
    expect(ticking.size).toBe(1);
    act(() => {
      applySandboxDeployFrame(client, "acme", stepDone(1, "build", 0, 213));
      applySandboxDeployFrame(client, "acme", finished(300));
    });
    await waitFor(() => expect(phaseOf()).toBe("done"));
    expect(ticking.size).toBe(0);

    // A stopped try does not tick either.
    cleanup();
    mockApi({ lastDeploy: running([row(1, "build", "running", 0)]) });
    renderPage();
    await waitFor(() => expect(phaseOf()).toBe("running"));
    vi.setSystemTime(T0 + 1000 + STOPPED_AFTER_MS + 5000);
    await waitFor(() => expect(phaseOf()).toBe("stopped"), { timeout: 3000 });
    await waitFor(() => expect(ticking.size).toBe(0));
  });

  it("reads the first table the server can serve, and says a table newer than the sandbox needs a deploy", async () => {
    signInAs("owner");
    useStudioStore.setState({ projectState: { ...blueprint, entities: [{ name: "drafts", fields: [] }, ...blueprint.entities] } as BlueprintState });
    mockApi({
      lastDeploy: { ...running([row(1, "build", "succeeded", 0, 80)]), status: "succeeded", durationMs: 900 },
      sandbox: { sandboxId: "sbx-acme", status: "active", deployedRev: 3 },
      tables: ["sample_usage_entries"],
      sample: json({ error: { code: "SANDBOX_OUT_OF_DATE", message: "no table" } }, 409),
    });
    renderPage();
    await waitFor(() =>
      expect(section().querySelector('[data-slot="sample-request"]')?.textContent ?? "").toMatch(/\/sandbox\/app\/data\/sample_usage_entries$/),
    );
    fireEvent.click(within(section()).getByTestId("try-send-request"));
    await waitFor(() => expect(within(section()).getByTestId("try-response-error").textContent).toContain("Deploy again to try the new table."));
  });
});
