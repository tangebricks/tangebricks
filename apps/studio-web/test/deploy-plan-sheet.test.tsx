// Story 11.3: the deploy plan sheet. The plan's counts, the "Before you deploy" checks from the plan response with a
// missing secret's inline add, the Cloudflare token line from the tokens API (its last real check, Re-check) and none for
// the sandbox, what changes and the SQL, the deploy's progress, the error state, and the role checks. Story 11.4: the
// upgrade acknowledgement (a refused plan planned again, a refused deploy sent again as it was), the destructive confirm,
// the no-op, hot-apply and promoted notes, the account plan, the OpenAPI download, the Upgrades section opened on
// request, and a sheet opened while a deploy of another build runs.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DONE_NOT_RECORDED } from "../src/copy/deploys.ts";
import { DEFAULT_VIEW } from "../src/navigation.ts";
import { TIMED_JOBS_COPY } from "../src/copy/timed-jobs.ts";
import { PLAN_SHEET_COPY } from "../src/copy/deploys.ts";
import { DeployPlanSheet } from "../src/pages/deploys/plan-sheet.tsx";
import type { DeployPlanSheetProps } from "../src/pages/deploys/plan-sheet.tsx";
import { useCloudflareConnect } from "../src/data/cloudflare-sign-in.ts";
import { useStudioStore } from "../src/store.ts";

const now = Date.now();
const iso = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();

function planBody(overrides: Record<string, unknown> = {}) {
  return {
    project: "acme",
    orgId: "org_1",
    envName: "preview",
    revision: 9,
    deployedRev: 7,
    action: "update",
    worker: { scriptName: "px-acme-preview", currentBuildHash: "old0000000000", nextBuildHash: "new0123456789ab", changed: true },
    d1: {
      databaseName: "px-acme-db",
      createDatabase: false,
      pendingMigrations: ["0002_invoices.sql"],
      pendingMigrationSql: { "0002_invoices.sql": "CREATE TABLE invoices (id TEXT PRIMARY KEY);" },
      destructiveWarnings: [],
    },
    queues: [],
    cronTriggers: { currentCrons: [], nextCrons: [], schedulesCount: 0, changed: false },
    workflows: [{ workflowName: "low-balance", className: "LowBalance", action: "create" }],
    secrets: [{ name: "STRIPE_SECRET_KEY", requiredByBrick: "checkout-gateway", status: "missing" }],
    blockers: [{ code: "MISSING_REQUIRED_SECRETS", message: "m", remediation: "r" }],
    preflight: {
      tokenPermissions: { ok: true, accountId: "acct", accountName: "Acme", tokenRef: "tok_1", scopes: [] },
      readiness: { ok: true, ready: true, issues: [] },
      secrets: { ok: false, items: [] },
    },
    environment: { envName: "preview", target: { type: "byoc", accountId: "acct", tokenRef: "tok_1", envName: "preview" } },
    ...overrides,
  };
}

const TOKENS = {
  orgId: "org_1",
  tokens: [
    {
      tokenRef: "tok_1",
      orgId: "org_1",
      accountId: "acct",
      accountName: "Acme",
      tokenLast4: "4411",
      scopes: [],
      status: "active",
      createdAt: iso(600),
      lastVerifiedAt: iso(5),
    },
  ],
};

type Handler = (body: unknown) => { status: number; body: unknown } | Promise<{ status: number; body: unknown }>;
let routes: Record<string, Handler> = {};
let calls: Array<{ method: string; path: string; body: unknown }> = [];
const fetchBefore = globalThis.fetch;

const TIMED_JOBS = [
  { id: "subscription-plans/plan-credits", does: "Adds this period's credits, once." },
  { id: "app/run-retention", does: "Deletes the app's own old run data." },
];
const timedJobsRefusal = {
  code: "TIMED_JOBS_CONFIRMATION_REQUIRED",
  message: "m",
  requiredTimedJobs: TIMED_JOBS.map((j) => j.id),
  timedJobs: TIMED_JOBS,
};

function route(method: string, path: string, handler: Handler | unknown, status = 200) {
  routes[`${method} ${path}`] = typeof handler === "function" ? (handler as Handler) : () => ({ status, body: handler });
}

function signIn(role: "owner" | "viewer") {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
    projects: [{ project: "acme", orgId: "org_1", revision: 9, semanticHash: "h", updatedAt: iso(0) }],
    activeProjectId: "acme",
    currentRevision: 9,
    activeNav: "deploys",
    view: { ...DEFAULT_VIEW },
  });
}

function renderSheet(props: Partial<DeployPlanSheetProps> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const all: DeployPlanSheetProps = {
    open: true,
    project: "acme",
    orgId: "org_1",
    envName: "preview",
    onClose: vi.fn(),
    onFix: vi.fn(),
    ...props,
  };
  render(
    <QueryClientProvider client={client}>
      <DeployPlanSheet {...all} />
    </QueryClientProvider>,
  );
  return all;
}

beforeEach(() => {
  routes = {};
  calls = [];
  route("POST", "/api/projects/acme/environments/preview/plan", planBody());
  route("GET", "/api/orgs/org_1/cloudflare-tokens", TOKENS);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, "http://studio.test");
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: url.pathname, body });
    const handler = routes[`${method} ${url.pathname}`];
    if (!handler) return new Promise<Response>(() => {});
    const answer = await handler(body);
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = fetchBefore;
});

const sheet = () => screen.getByTestId("deploy-plan-sheet");

const MAJORS = [
  { brick: "brick-a", from: "1.4.0", to: "2.0.0", acknowledge: "brick-a@2" },
  { brick: "brick-b", from: "3.1.2", to: "4.0.0", acknowledge: "brick-b@4" },
];

function majorRefusal(open: typeof MAJORS) {
  return {
    error: {
      code: "UPGRADE_MAJOR_REQUIRES_ACK",
      message: "needs acknowledgement",
      refusals: open.map((m) => ({ code: "UPGRADE_MAJOR_REQUIRES_ACK", brick: m.brick, from: m.from, to: m.to, acknowledge: m.acknowledge, message: "m" })),
      requiresAcknowledgement: open.map((m) => m.acknowledge),
    },
  };
}

function deployedBody(overrides: Record<string, unknown> = {}) {
  return { ok: true, deployId: "dep_1", envName: "preview", revision: 9, noChanges: false, steps: [], deployment: { url: "u", buildHash: "b" }, ...overrides };
}
const isDisabled = (el: HTMLElement) => el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true";

/** Story 14.52: the plan says what the triggers of the workflows that ship do, once deployed. */
describe("the plan of a revision with workflows", () => {
  it("says it once, and not for a revision without any", async () => {
    route("POST", "/api/projects/acme/environments/preview/plan", planBody({ workflowCount: 2 }));
    renderSheet();
    expect((await screen.findByTestId("deploy-plan-workflows")).textContent).toBe(PLAN_SHEET_COPY.workflowsNote);
    cleanup();
    route("POST", "/api/projects/acme/environments/preview/plan", planBody({ workflowCount: 0 }));
    renderSheet();
    await waitFor(() => expect(screen.getByTestId("deploy-plan-reason").textContent).not.toBe(PLAN_SHEET_COPY.loadingReason));
    expect(screen.queryByTestId("deploy-plan-workflows")).toBeNull();
  });
});

describe("Deploy plan sheet (story 11.3)", () => {
  it("shows the counts, the checks from the plan, the token's last real check, what changes and the SQL", async () => {
    signIn("owner");
    renderSheet();
    expect(screen.getByRole("status", { name: "Working out the deploy plan" })).toBeDefined();
    await waitFor(() => expect(sheet().getAttribute("data-state")).toBe("ready"));

    const counts = screen.getByTestId("deploy-plan-counts");
    expect(within(counts).getByText("Will create").nextElementSibling?.textContent).toContain("1");
    expect(within(counts).getByText("Will change").nextElementSibling?.textContent).toContain("2");
    expect(within(counts).getByText("Will remove").nextElementSibling?.textContent).toContain("0");

    const secret = screen.getByTestId("deploy-plan-check-secret-STRIPE_SECRET_KEY");
    expect(secret.textContent).toContain("The checkout-gateway brick needs the secret STRIPE_SECRET_KEY.");
    expect(secret.textContent).toContain("Missing");
    expect(sheet().textContent).not.toContain("MISSING_REQUIRED_SECRETS");

    const token = await screen.findByTestId("deploy-plan-token-line");
    expect(token.textContent).toContain("The Cloudflare token for Acme (ending 4411) works.");
    expect(token.textContent).toContain("Last checked 5 min ago");
    expect(sheet().textContent).not.toContain("4/4");

    const plan = screen.getByRole("region", { name: "The deploy plan" });
    expect(plan.textContent).toContain("px-acme-preview");
    expect(plan.textContent).toContain("low-balance");
    expect(within(plan).getByLabelText("SQL of 0002_invoices.sql").textContent).toContain("CREATE TABLE invoices");

    // Blocked: the footer says why, and Deploy says so too.
    expect(screen.getByTestId("deploy-plan-reason").textContent).toBe("Fix the checks marked Blocked or Missing to deploy");
    expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(true);
  });

  it("after a deploy that didn't finish, a plan with nothing new still offers Deploy and says why", async () => {
    signIn("owner");
    const same = { action: "noop", missingSecrets: [], secrets: [], blockers: [] };
    route("POST", "/api/projects/acme/environments/preview/plan", planBody({ ...same, lastDeployDidNotPass: { since: iso(5) } }));
    renderSheet();
    const note = await screen.findByTestId("deploy-plan-not-passed");
    expect(note.textContent).toContain("The last deploy to Preview didn't finish");
    expect(screen.queryByTestId("deploy-plan-noop")).toBeNull();
    await waitFor(() => expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(false));
    cleanup();

    route("POST", "/api/projects/acme/environments/preview/plan", planBody({ ...same, accountChanged: true }));
    renderSheet();
    const changed = await screen.findByTestId("deploy-plan-account-changed");
    expect(changed.textContent).toContain("Preview is connected to another Cloudflare account now");
    expect(changed.textContent).not.toContain("couldn't read");
    cleanup();
    // Story 14.51: what the plan says about the rows that are there; there is nothing to confirm.
    const noted = planBody(same) as { d1: object };
    route("POST", "/api/projects/acme/environments/preview/plan", { ...noted, d1: { ...noted.d1, notes: ["Rows are not changed."] } });
    renderSheet();
    expect((await screen.findByTestId("deploy-plan-database-notes")).textContent).toContain("Rows are not changed.");
    cleanup();
    route("POST", "/api/projects/acme/environments/preview/plan", planBody({ ...same, accountChanged: true, databaseNotRead: true }));
    renderSheet();
    expect((await screen.findByTestId("deploy-plan-account-changed")).textContent).toContain("couldn't read this account's database");
    expect(screen.queryByTestId("deploy-plan-noop")).toBeNull();
    await waitFor(() => expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(false));
    cleanup();

    route("POST", "/api/projects/acme/environments/preview/plan", planBody({ ...same, deployRunning: true }));
    renderSheet();
    await screen.findByTestId("deploy-plan-may-run");
    expect(screen.queryByTestId("deploy-plan-noop")).toBeNull();
    expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(true);
    cleanup();

    route("POST", "/api/projects/acme/environments/preview/plan", planBody(same));
    renderSheet();
    await screen.findByTestId("deploy-plan-noop");
    expect(screen.queryByTestId("deploy-plan-not-passed")).toBeNull();
    expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(true);
  });

  it("story 16.6: when the access to the account ended, Connect again closes the plan and opens the connect sheet", async () => {
    signIn("owner");
    route("POST", "/api/projects/acme/environments/preview/plan", { ok: false, error: { code: "CLOUDFLARE_ACCESS_ENDED", message: "x" } }, 403);
    route("GET", "/api/projects/acme/environments", {
      project: "acme",
      orgId: "org_1",
      activeToken: null,
      environments: [{ envName: "preview", accountName: "Acme", target: { type: "byoc", tokenRef: "tok_old" } }],
    });
    const onClose = vi.fn();
    renderSheet({ onClose });
    const again = await screen.findByTestId("deploy-plan-connect-again");
    expect(screen.getByTestId("deploy-plan-sheet").textContent).toContain("Studio no longer has access to this Cloudflare account.");
    fireEvent.click(again);
    expect(onClose).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(useCloudflareConnect.getState().view).toMatchObject({ kind: "connect", replacing: { tokenRef: "tok_old" } }));
    useCloudflareConnect.setState({ view: null });
  });

  it("adds a missing secret inline, then plans again", async () => {
    signIn("owner");
    const meta = (ref: string) => ({
      id: ref,
      ref,
      kind: "brick_secret",
      label: "STRIPE_SECRET_KEY",
      appOrBrick: "checkout-gateway",
      envScope: "all",
      keyHint: "only",
      status: "valid",
      usedBy: [],
      updatedAt: iso(0),
    });
    let secrets: Array<ReturnType<typeof meta>> = [];
    route("GET", "/api/projects/acme/secrets", () => ({ status: 200, body: { secrets } }));
    route("POST", "/api/projects/acme/secrets", (body: unknown) => {
      secrets = [meta((body as { ref: string }).ref)];
      route(
        "POST",
        "/api/projects/acme/environments/preview/plan",
        planBody({ secrets: [{ name: "STRIPE_SECRET_KEY", requiredByBrick: "checkout-gateway", status: "present" }], blockers: [] }),
      );
      return { status: 200, body: { ok: true, secret: secrets[0] } };
    });
    renderSheet();
    const input = await screen.findByTestId("deploy-plan-secret-input-STRIPE_SECRET_KEY");
    fireEvent.change(input, { target: { value: "sk_test_example_only" } });
    fireEvent.click(screen.getByTestId("deploy-plan-secret-save-STRIPE_SECRET_KEY"));
    await waitFor(() => expect(screen.getByTestId("deploy-plan-check-secret-STRIPE_SECRET_KEY").textContent).toContain("is set"));
    const saved = calls.find((c) => c.method === "POST" && c.path === "/api/projects/acme/secrets")!;
    expect(saved.body).toMatchObject({
      ref: "sec_stripe_secret_key",
      kind: "brick_secret",
      appOrBrick: "checkout-gateway",
      bindTarget: { targetKind: "brick", targetId: "checkout-gateway", secretName: "STRIPE_SECRET_KEY" },
    });
    expect(screen.getByTestId("deploy-plan-reason").textContent).toBe("Deploys revision r9 to Preview.");
  });

  it("re-checks the token with Cloudflare and shows the new check", async () => {
    signIn("owner");
    route("POST", "/api/orgs/org_1/cloudflare-tokens/tok_1/recheck", () => {
      route("GET", "/api/orgs/org_1/cloudflare-tokens", { ...TOKENS, tokens: [{ ...TOKENS.tokens[0], lastVerifiedAt: iso(0) }] });
      return { status: 200, body: { ok: true, token: TOKENS.tokens[0], verification: { ok: true, missingPermissionLabels: [] } } };
    });
    renderSheet();
    fireEvent.click(await screen.findByTestId("deploy-plan-token-recheck"));
    await waitFor(() => expect(screen.getByTestId("deploy-plan-token-line").textContent).toContain("Last checked just now"));
  });

  it("a deploy that worked but was not fully recorded says so", async () => {
    signIn("owner");
    route("POST", "/api/projects/acme/environments/preview/plan", planBody({ secrets: [], blockers: [] }));
    const body = { ok: true, notRecorded: true, deployId: "dep_1", envName: "preview", revision: 9, noChanges: false, steps: [] };
    route("POST", "/api/projects/acme/environments/preview/deploy", { ...body, deployment: { url: "u", buildHash: "b" } });
    renderSheet();
    await waitFor(() => expect(screen.getByTestId("deploy-plan-reason").textContent).toBe("Deploys revision r9 to Preview."));
    fireEvent.click(screen.getByTestId("deploy-plan-deploy"));
    await waitFor(() => expect(document.body.textContent).toContain(DONE_NOT_RECORDED));
  });

  it("deploys and shows the progress, then the server's steps", async () => {
    signIn("owner");
    route("POST", "/api/projects/acme/environments/preview/plan", planBody({ secrets: [], blockers: [] }));
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    route("POST", "/api/projects/acme/environments/preview/deploy", async () => {
      await gate;
      return {
        status: 200,
        body: {
          ok: true,
          deployId: "dep_1",
          envName: "preview",
          revision: 9,
          noChanges: false,
          steps: [
            {
              stepOrder: 1,
              stepName: "worker_bundle",
              resourceKind: "worker",
              resourceName: "px-acme-preview",
              action: "update",
              status: "succeeded",
              summary: "",
              timestamp: "",
              durationMs: 900,
            },
          ],
          deployment: { url: "https://px-acme-preview.example.workers.dev", buildHash: "new" },
        },
      };
    });
    const updated = vi.fn();
    window.addEventListener("studio:environments-updated", updated);
    renderSheet();
    await waitFor(() => expect(screen.getByTestId("deploy-plan-reason").textContent).toBe("Deploys revision r9 to Preview."));
    fireEvent.click(screen.getByTestId("deploy-plan-deploy"));
    await waitFor(() => expect(sheet().getAttribute("data-state")).toBe("deploying"));
    expect(screen.getByTestId("deploy-plan-progress").textContent).toContain("Running");
    release();
    await waitFor(() => expect(sheet().getAttribute("data-state")).toBe("deployed"));
    const progress = screen.getByTestId("deploy-plan-progress");
    expect(progress.textContent).toContain("Upload your app");
    expect(progress.textContent).toContain("Preview now runs revision r9.");
    expect(updated).toHaveBeenCalled();
    expect(screen.queryByTestId("deploy-plan-deploy")).toBeNull();
    expect(screen.getByTestId("deploy-plan-cancel").textContent).toBe("Close");
    window.removeEventListener("studio:environments-updated", updated);
  });

  it("shows a refused deploy as a failed step in plain words, and plans again", async () => {
    signIn("owner");
    route("POST", "/api/projects/acme/environments/preview/plan", planBody({ secrets: [], blockers: [] }));
    route("POST", "/api/projects/acme/environments/preview/deploy", { ok: false, error: { code: "CLOUDFLARE_UNREACHABLE", message: "upstream 502" } }, 502);
    renderSheet();
    await waitFor(() => expect(screen.getByTestId("deploy-plan-reason").textContent).toBe("Deploys revision r9 to Preview."));
    fireEvent.click(screen.getByTestId("deploy-plan-deploy"));
    await waitFor(() => expect(sheet().getAttribute("data-state")).toBe("failed"));
    const progress = screen.getByTestId("deploy-plan-progress");
    expect(progress.textContent).toContain("Cloudflare didn't answer.");
    expect(progress.textContent).not.toMatch(/^CLOUDFLARE_UNREACHABLE/);
    fireEvent.click(within(progress).getByRole("button", { name: "Plan again" }));
    await waitFor(() => expect(screen.queryByTestId("deploy-plan-progress")).toBeNull());
  });

  it("after a refusal, Deploy waits for Plan again, which uses the plan the refusal carried", async () => {
    signIn("owner");
    route("POST", "/api/projects/acme/environments/preview/plan", planBody({ secrets: [], blockers: [] }));
    route(
      "POST",
      "/api/projects/acme/environments/preview/deploy",
      { ok: false, error: { code: "CLOUDFLARE_UNREACHABLE", message: "upstream 502" }, plan: planBody({ secrets: [], blockers: [], revision: 10 }) },
      502,
    );
    renderSheet();
    await waitFor(() => expect(screen.getByTestId("deploy-plan-reason").textContent).toBe("Deploys revision r9 to Preview."));
    fireEvent.click(screen.getByTestId("deploy-plan-deploy"));
    await waitFor(() => expect(sheet().getAttribute("data-state")).toBe("failed"));
    expect(screen.getByTestId("deploy-plan-reason").textContent).toBe("The last deploy didn't finish. Plan again before you deploy");
    expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(true);
    const plansBefore = calls.filter((c) => c.path.endsWith("/plan")).length;
    fireEvent.click(within(screen.getByTestId("deploy-plan-progress")).getByRole("button", { name: "Plan again" }));
    await waitFor(() => expect(screen.getByTestId("deploy-plan-reason").textContent).toBe("Deploys revision r10 to Preview."));
    expect(calls.filter((c) => c.path.endsWith("/plan")).length).toBe(plansBefore);
    expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(false);
  });

  it("a deploy left running by a closed sheet shows in the next one, which can't start a second", async () => {
    signIn("owner");
    route("POST", "/api/projects/acme/environments/preview/plan", planBody({ secrets: [], blockers: [] }));
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    route("POST", "/api/projects/acme/environments/preview/deploy", async () => {
      await gate;
      return {
        status: 200,
        body: { ok: true, deployId: "dep_1", envName: "preview", revision: 9, noChanges: false, steps: [], deployment: { url: "u", buildHash: "b" } },
      };
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const props: DeployPlanSheetProps = {
      open: true,
      project: "acme",
      orgId: "org_1",
      envName: "preview",
      onClose: vi.fn(),
      onFix: vi.fn(),
    };
    const view = render(
      <QueryClientProvider client={client}>
        <DeployPlanSheet key="first" {...props} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("deploy-plan-reason").textContent).toBe("Deploys revision r9 to Preview."));
    fireEvent.click(screen.getByTestId("deploy-plan-deploy"));
    await waitFor(() => expect(sheet().getAttribute("data-state")).toBe("deploying"));
    // closed mid-deploy (the shell unmounts it), then opened again
    view.rerender(<QueryClientProvider client={client}>{null}</QueryClientProvider>);
    view.rerender(
      <QueryClientProvider client={client}>
        <DeployPlanSheet key="second" {...props} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(sheet().getAttribute("data-state")).toBe("deploying"));
    expect(screen.getByTestId("deploy-plan-progress").textContent).toContain("Running");
    expect(screen.getByTestId("deploy-plan-reason").textContent).toBe(PLAN_SHEET_COPY.deployingReason);
    fireEvent.click(screen.getByTestId("deploy-plan-deploy"));
    expect(calls.filter((c) => c.path.endsWith("/deploy"))).toHaveLength(1);
    release();
    // It follows that deploy (the same build) to its answer.
    await waitFor(() => expect(sheet().getAttribute("data-state")).toBe("deployed"));
    expect(screen.getByTestId("deploy-plan-progress").textContent).toContain("Preview now runs revision r9.");
    expect(calls.filter((c) => c.path.endsWith("/deploy"))).toHaveLength(1);
  });

  it("a refused plan shows each major; acknowledging one plans again with it, then both let the plan and the deploy through", async () => {
    signIn("owner");
    route("POST", "/api/projects/acme/environments/preview/plan", (body: unknown) => {
      const acks = ((body as { acknowledgeUpgrades?: string[] }).acknowledgeUpgrades ?? []) as string[];
      const open = MAJORS.filter((m) => !acks.includes(m.acknowledge));
      return open.length > 0 ? { status: 422, body: majorRefusal(open) } : { status: 200, body: planBody({ secrets: [], blockers: [] }) };
    });
    route("POST", "/api/projects/acme/environments/preview/deploy", deployedBody());
    renderSheet();
    const panel = await screen.findByTestId("deploy-plan-upgrade-ack");
    for (const m of MAJORS) expect(panel.textContent).toContain(`${m.brick}: ${m.from} → ${m.to} (major)`);
    expect(screen.getByTestId("deploy-plan-reason").textContent).toBe(PLAN_SHEET_COPY.acknowledgeReason);
    expect(screen.queryByTestId("deploy-plan-error")).toBeNull();
    expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(true);

    fireEvent.click(screen.getByTestId("deploy-plan-upgrade-ack-checkbox-brick-a"));
    expect(screen.getByTestId("deploy-plan-upgrade-ack-confirm").textContent).toBe(PLAN_SHEET_COPY.acknowledgeAndPlan);
    fireEvent.click(screen.getByTestId("deploy-plan-upgrade-ack-confirm"));
    await waitFor(() => expect(screen.queryByTestId("deploy-plan-upgrade-ack-row-brick-a")).toBeNull());
    expect(screen.getByTestId("deploy-plan-upgrade-ack-row-brick-b")).toBeDefined();
    expect(screen.getByTestId("deploy-plan-upgrade-ack-sent").textContent).toContain("brick-a@2");
    expect(calls.filter((c) => c.path.endsWith("/plan")).map((c) => (c.body as { acknowledgeUpgrades?: string[] }).acknowledgeUpgrades ?? null)).toEqual([
      null,
      ["brick-a@2"],
    ]);

    fireEvent.click(screen.getByTestId("deploy-plan-upgrade-ack-checkbox-brick-b"));
    fireEvent.click(screen.getByTestId("deploy-plan-upgrade-ack-confirm"));
    await waitFor(() => expect(screen.getByTestId("deploy-plan-reason").textContent).toBe("Deploys revision r9 to Preview."));
    expect(screen.getByTestId("deploy-plan-acknowledged-upgrades").textContent).toContain("brick-a@2, brick-b@4");
    fireEvent.click(screen.getByTestId("deploy-plan-deploy"));
    await waitFor(() => expect(sheet().getAttribute("data-state")).toBe("deployed"));
    expect(calls.filter((c) => c.path.endsWith("/deploy")).map((c) => c.body)).toEqual([{ orgId: "org_1", acknowledgeUpgrades: ["brick-a@2", "brick-b@4"] }]);
  });

  it("Story 14.15: sends what the plan showed; when something else would go live, Plan again asks for the new plan and sends that", async () => {
    signIn("owner");
    const shown = (build: string) => ({ buildHash: build, revision: 9, accountId: "acct", migrations: "m1" });
    let build = "build-1";
    route("POST", "/api/projects/acme/environments/preview/plan", () => ({ status: 200, body: planBody({ secrets: [], blockers: [], shown: shown(build) }) }));
    route("POST", "/api/projects/acme/environments/preview/deploy", (body: unknown) =>
      (body as { shown: { buildHash: string } }).shown.buildHash === build
        ? { status: 200, body: deployedBody() }
        : { status: 409, body: { ok: false, error: { code: "PLAN_OUTDATED", message: "not what the plan showed" } } },
    );
    renderSheet();
    await waitFor(() => expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(false));
    build = "build-2";
    fireEvent.click(screen.getByTestId("deploy-plan-deploy"));
    await waitFor(() => expect(sheet().getAttribute("data-state")).toBe("failed"));
    const progress = screen.getByTestId("deploy-plan-progress");
    expect(progress.textContent).toContain("Something else would go live now than what you were shown, so nothing went live.");
    expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(true);
    fireEvent.click(within(progress).getByRole("button", { name: "Plan again" }));
    await waitFor(() => expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(false));
    fireEvent.click(screen.getByTestId("deploy-plan-deploy"));
    await waitFor(() => expect(sheet().getAttribute("data-state")).toBe("deployed"));
    const sent = calls.filter((c) => c.path.endsWith("/deploy")).map((c) => c.body);
    expect(sent).toEqual([
      { orgId: "org_1", shown: shown("build-1") },
      { orgId: "org_1", shown: shown("build-2") },
    ]);
  });

  it("Story 14.15: a refusal's plan that doesn't say what it shows is not used in place of one that does", async () => {
    signIn("owner");
    const shown = { buildHash: "build-1", revision: 9 };
    route("POST", "/api/projects/acme/environments/preview/plan", planBody({ secrets: [], blockers: [], shown }));
    route(
      "POST",
      "/api/projects/acme/environments/preview/deploy",
      { ok: false, error: { code: "CLOUDFLARE_UNREACHABLE", message: "x" }, plan: planBody({ blockers: [] }) },
      502,
    );
    renderSheet();
    await waitFor(() => expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(false));
    for (const times of [1, 2]) {
      fireEvent.click(screen.getByTestId("deploy-plan-deploy"));
      await waitFor(() => expect(sheet().getAttribute("data-state")).toBe("failed"));
      expect(calls.filter((c) => c.path.endsWith("/deploy")).map((c) => c.body)).toEqual(Array.from({ length: times }, () => ({ orgId: "org_1", shown })));
      fireEvent.click(within(screen.getByTestId("deploy-plan-progress")).getByRole("button", { name: "Plan again" }));
      await waitFor(() => expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(false));
    }
  });

  it("Story 14.15: the data confirm holds for the migrations it was given for, not for others of the same name", async () => {
    signIn("owner");
    let migrations = "m1";
    const warning = { migrationName: "0003_drop.sql", kind: "DROP_TABLE", statement: "DROP TABLE old", message: "m" };
    const d1 = { databaseName: "d", createDatabase: false, pendingMigrations: ["0003_drop.sql"], pendingMigrationSql: {}, destructiveWarnings: [warning] };
    route("POST", "/api/projects/acme/environments/preview/plan", () => ({
      status: 200,
      body: planBody({ secrets: [], blockers: [], d1, shown: { buildHash: "b", migrations } }),
    }));
    route("POST", "/api/projects/acme/environments/preview/deploy", { ok: false, error: { code: "PLAN_OUTDATED", message: "x" } }, 409);
    renderSheet();
    const box = "destructive-migration-confirm-checkbox";
    fireEvent.click(await screen.findByTestId(box));
    await waitFor(() => expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(false));
    fireEvent.click(screen.getByTestId("deploy-plan-deploy"));
    await waitFor(() => expect(sheet().getAttribute("data-state")).toBe("failed"));
    migrations = "m2";
    fireEvent.click(within(screen.getByTestId("deploy-plan-progress")).getByRole("button", { name: "Plan again" }));
    await waitFor(() => expect(screen.queryByTestId("deploy-plan-progress")).toBeNull());
    await waitFor(() => expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(true));
    expect(screen.getByTestId("deploy-plan-reason").textContent).toBe(PLAN_SHEET_COPY.destructive.reason);
  });

  it.each(["preview", "production"] as const)(
    "Story 14.54: %s starts timed jobs only with the box ticked, and sends exactly the jobs it listed",
    async (envName) => {
      signIn("owner");
      const timedJobs = { jobs: TIMED_JOBS, confirm: true };
      const action = envName === "production" ? "promote" : "deploy";
      const cronTriggers = { currentCrons: [], nextCrons: ["* * * * *"] };
      const promoted = envName === "production" ? { promotedFromEnv: "preview" } : {};
      route("POST", `/api/projects/acme/environments/${envName}/plan`, planBody({ envName, secrets: [], blockers: [], timedJobs, cronTriggers, ...promoted }));
      route("POST", `/api/projects/acme/environments/${envName}/${action}`, deployedBody());
      renderSheet({ envName });
      const step = await screen.findByRole("group", { name: TIMED_JOBS_COPY.titles.deploy });
      for (const job of TIMED_JOBS) expect(step.textContent).toContain(job.does);
      expect(step.textContent).toContain("1 of the 5 Cron Triggers");
      expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(true);
      expect(screen.getByTestId("deploy-plan-reason").textContent).toBe(TIMED_JOBS_COPY.reason);
      const box = within(step).getByRole("checkbox", { name: TIMED_JOBS_COPY.label(envName === "production" ? "Production" : "Preview") });
      fireEvent.click(box);
      fireEvent.click(box);
      expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(true);
      fireEvent.click(box);
      fireEvent.click(screen.getByTestId("deploy-plan-deploy"));
      await waitFor(() => expect(sheet().getAttribute("data-state")).toBe("deployed"));
      const sent = calls.filter((c) => c.path.endsWith(`/${action}`)).map((c) => c.body as Record<string, unknown>);
      expect(sent.map((b) => b.confirmTimedJobs)).toEqual([TIMED_JOBS.map((j) => j.id)]);
      expect(screen.queryByTestId("timed-jobs-confirm")).toBeNull();
    },
  );

  it("Story 14.54: jobs that only the deploy's answer names are asked then, beside what was confirmed before, and stay confirmed", async () => {
    signIn("owner");
    const warning = { migrationName: "0003_drop.sql", kind: "DROP_TABLE", statement: "DROP TABLE old", message: "m" };
    const d1 = { databaseName: "d", createDatabase: false, pendingMigrations: ["0003_drop.sql"], pendingMigrationSql: {}, destructiveWarnings: [warning] };
    route("POST", "/api/projects/acme/environments/preview/plan", planBody({ secrets: [], blockers: [], d1, timedJobs: { jobs: TIMED_JOBS, confirm: false } }));
    let answers = 0;
    route("POST", "/api/projects/acme/environments/preview/deploy", (body: unknown) => {
      answers += 1;
      if (!(body as { confirmTimedJobs?: string[] }).confirmTimedJobs) return { status: 422, body: { ok: false, error: timedJobsRefusal } };
      return answers === 2 ? { status: 503, body: { ok: false, error: { code: "DEPLOY_FAILED", message: "x" } } } : { status: 200, body: deployedBody() };
    });
    renderSheet();
    fireEvent.click(await screen.findByTestId("destructive-migration-confirm-checkbox"));
    expect(screen.queryByTestId("timed-jobs-confirm")).toBeNull();
    fireEvent.click(screen.getByTestId("deploy-plan-deploy"));

    const step = await screen.findByTestId("timed-jobs-confirm");
    await waitFor(() => expect(document.activeElement).toBe(step));
    expect(sheet().getAttribute("data-state")).toBe("ready");
    expect(screen.queryByTestId("deploy-plan-progress")).toBeNull();
    expect(screen.getByTestId("deploy-plan-reason").textContent).toBe(TIMED_JOBS_COPY.reason);
    fireEvent.click(screen.getByTestId("timed-jobs-confirm-checkbox"));
    fireEvent.click(screen.getByTestId("deploy-plan-deploy"));
    // It fails for another reason: the yes still holds for the next try.
    await waitFor(() => expect(sheet().getAttribute("data-state")).toBe("failed"));
    fireEvent.click(within(screen.getByTestId("deploy-plan-progress")).getByRole("button", { name: "Plan again" }));
    await waitFor(() => expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(false));
    fireEvent.click(screen.getByTestId("deploy-plan-deploy"));
    await waitFor(() => expect(sheet().getAttribute("data-state")).toBe("deployed"));
    const ids = TIMED_JOBS.map((j) => j.id);
    const sent = calls.filter((c) => c.path.endsWith("/deploy")).map((c) => c.body as Record<string, unknown>);
    expect(sent.map((b) => [b.confirmedMigrationNames, b.confirmTimedJobs])).toEqual([
      [["0003_drop.sql"], undefined],
      [["0003_drop.sql"], ids],
      [["0003_drop.sql"], ids],
    ]);
  });

  it("Story 14.54: a yes does not carry over to another list of jobs", async () => {
    signIn("owner");
    route("POST", "/api/projects/acme/environments/preview/plan", planBody({ secrets: [], blockers: [], timedJobs: { jobs: TIMED_JOBS, confirm: true } }));
    const timedJobs = [...TIMED_JOBS, { id: "cron-alarms/due-schedules", does: "Calls the web addresses." }];
    route("POST", "/api/projects/acme/environments/preview/deploy", { ok: false, error: { ...timedJobsRefusal, timedJobs } }, 422);
    renderSheet();
    fireEvent.click(await screen.findByTestId("timed-jobs-confirm-checkbox"));
    fireEvent.click(screen.getByTestId("deploy-plan-deploy"));
    await waitFor(() => expect(screen.getByTestId("timed-jobs-confirm").textContent).toContain("Calls the web addresses."));
    expect(screen.getByTestId("timed-jobs-confirm-checkbox").getAttribute("aria-checked")).toBe("false");
    expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(true);
  });

  it("Story 14.15: Production says which secret it gets from Preview", async () => {
    signIn("owner");
    const secrets = [{ name: "BETTER_AUTH_SECRET", requiredByBrick: "core-auth", status: "present", savedFor: "preview" }];
    route("POST", "/api/projects/acme/environments/production/plan", planBody({ envName: "production", promotedFromEnv: "preview", secrets, blockers: [] }));
    renderSheet({ envName: "production" });
    const line = await screen.findByTestId("deploy-plan-check-secret-BETTER_AUTH_SECRET");
    expect(line.textContent).toContain("Production gets the same value with this promotion.");
  });

  it("a deploy refused for a major is sent again as it was, with the acknowledgements", async () => {
    signIn("owner");
    route("POST", "/api/projects/acme/environments/preview/plan", planBody({ secrets: [], blockers: [] }));
    route("POST", "/api/projects/acme/environments/preview/deploy", (body: unknown) =>
      ((body as { acknowledgeUpgrades?: string[] }).acknowledgeUpgrades ?? []).length === 2
        ? { status: 200, body: deployedBody() }
        : { status: 422, body: { ok: false, ...majorRefusal(MAJORS) } },
    );
    renderSheet();
    await waitFor(() => expect(screen.getByTestId("deploy-plan-reason").textContent).toBe("Deploys revision r9 to Preview."));
    fireEvent.click(screen.getByTestId("deploy-plan-deploy"));
    await screen.findByTestId("deploy-plan-upgrade-ack");
    expect(screen.queryByTestId("deploy-plan-progress")).toBeNull();
    expect(screen.getByTestId("deploy-plan-reason").textContent).toBe(PLAN_SHEET_COPY.acknowledgeReason);
    expect(screen.getByTestId("deploy-plan-upgrade-ack-confirm").textContent).toBe("Acknowledge and deploy to Preview");
    // The acknowledgement sends the refused deploy again (no plan in between).
    for (const m of MAJORS) fireEvent.click(screen.getByTestId(`deploy-plan-upgrade-ack-checkbox-${m.brick}`));
    fireEvent.click(screen.getByTestId("deploy-plan-upgrade-ack-confirm"));
    await waitFor(() => expect(sheet().getAttribute("data-state")).toBe("deployed"));
    const deploys = calls.filter((c) => c.path.endsWith("/deploy")).map((c) => c.body);
    expect(deploys).toEqual([{ orgId: "org_1" }, { orgId: "org_1", acknowledgeUpgrades: ["brick-a@2", "brick-b@4"] }]);
    // Sent again straight away, without planning again first (a plan follows the successful deploy).
    const order = calls.filter((c) => c.path.endsWith("/plan") || c.path.endsWith("/deploy")).map((c) => c.path.split("/").pop());
    expect(order.slice(0, 3)).toEqual(["plan", "deploy", "deploy"]);
  });

  it("a deploy that deletes data waits for the inline confirm, which it sends with every migration named", async () => {
    signIn("owner");
    const warnings = [
      { migrationName: "9901_drop.sql", statement: "DROP TABLE legacy_sessions", kind: "drop_table", affectedTable: "legacy_sessions", message: "Drops it" },
      { migrationName: "9901_drop.sql", statement: "ALTER", kind: "drop_column", affectedTable: "invoices", affectedColumn: "title", message: "Drops title" },
    ];
    const destructivePlan = planBody({ secrets: [], blockers: [] });
    route("POST", "/api/projects/acme/environments/preview/plan", { ...destructivePlan, d1: { ...destructivePlan.d1, destructiveWarnings: warnings } });
    route("POST", "/api/projects/acme/environments/preview/deploy", deployedBody());
    renderSheet();
    const step = await screen.findByTestId("destructive-migration-guard");
    expect(step.textContent).toContain("Deletes the table: legacy_sessions, in 9901_drop.sql");
    expect(step.textContent).toContain("Deletes: the title column of invoices, in 9901_drop.sql");
    expect(screen.getByTestId("deploy-plan-reason").textContent).toBe(PLAN_SHEET_COPY.destructive.reason);
    expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(true);
    expect(screen.queryByRole("dialog", { name: /delete/i })).toBeNull();
    fireEvent.click(screen.getByTestId("destructive-migration-confirm-checkbox"));
    await waitFor(() => expect(screen.getByTestId("deploy-plan-reason").textContent).toBe("Deploys revision r9 to Preview."));
    fireEvent.click(screen.getByTestId("deploy-plan-deploy"));
    await waitFor(() => expect(sheet().getAttribute("data-state")).toBe("deployed"));
    expect(calls.filter((c) => c.path.endsWith("/deploy")).map((c) => c.body)).toEqual([
      { orgId: "org_1", confirmDestructive: true, confirmedMigrationNames: ["9901_drop.sql"] },
    ]);
  });

  it("a deploy refused for unconfirmed data loss asks for the confirm, then sends it", async () => {
    signIn("owner");
    route("POST", "/api/projects/acme/environments/preview/plan", planBody({ secrets: [], blockers: [] }));
    route("POST", "/api/projects/acme/environments/preview/deploy", (body: unknown) =>
      (body as { confirmDestructive?: boolean }).confirmDestructive
        ? { status: 200, body: deployedBody() }
        : {
            status: 422,
            body: { ok: false, error: { code: "DESTRUCTIVE_MIGRATION_CONFIRMATION_REQUIRED", message: "m", requiredMigrationNames: ["0002_drop.sql"] } },
          },
    );
    renderSheet();
    await waitFor(() => expect(screen.getByTestId("deploy-plan-reason").textContent).toBe("Deploys revision r9 to Preview."));
    fireEvent.click(screen.getByTestId("deploy-plan-deploy"));
    await screen.findByTestId("destructive-migration-guard");
    expect(sheet().getAttribute("data-state")).toBe("ready");
    fireEvent.click(screen.getByTestId("destructive-migration-confirm-checkbox"));
    fireEvent.click(screen.getByTestId("deploy-plan-deploy"));
    await waitFor(() => expect(sheet().getAttribute("data-state")).toBe("deployed"));
    expect(calls.filter((c) => c.path.endsWith("/deploy")).at(-1)?.body).toEqual({
      orgId: "org_1",
      confirmDestructive: true,
      confirmedMigrationNames: ["0002_drop.sql"],
    });
  });

  it("a sheet opened while a deploy of another build runs names it, waits, and starts no second one", async () => {
    signIn("owner");
    route("POST", "/api/projects/acme/environments/preview/plan", planBody({ secrets: [], blockers: [] }));
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    route("POST", "/api/projects/acme/environments/preview/deploy", async () => {
      await gate;
      return { status: 200, body: deployedBody() };
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const props: DeployPlanSheetProps = { open: true, project: "acme", orgId: "org_1", envName: "preview", onClose: vi.fn(), onFix: vi.fn() };
    const view = render(
      <QueryClientProvider client={client}>
        <DeployPlanSheet key="first" {...props} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("deploy-plan-reason").textContent).toBe("Deploys revision r9 to Preview."));
    fireEvent.click(screen.getByTestId("deploy-plan-deploy"));
    await waitFor(() => expect(sheet().getAttribute("data-state")).toBe("deploying"));
    // Meanwhile the project changed: the next sheet plans another build.
    const other = planBody({ secrets: [], blockers: [], revision: 10 });
    route("POST", "/api/projects/acme/environments/preview/plan", { ...other, worker: { ...other.worker, nextBuildHash: "other999999999" } });
    view.rerender(<QueryClientProvider client={client}>{null}</QueryClientProvider>);
    view.rerender(
      <QueryClientProvider client={client}>
        <DeployPlanSheet key="second" {...props} />
      </QueryClientProvider>,
    );
    await screen.findByTestId("deploy-plan-other-running");
    expect(screen.getByTestId("deploy-plan-reason").textContent).toBe(PLAN_SHEET_COPY.otherRunningReason);
    expect(screen.queryByTestId("deploy-plan-progress")).toBeNull();
    fireEvent.click(screen.getByTestId("deploy-plan-deploy"));
    expect(calls.filter((c) => c.path.endsWith("/deploy"))).toHaveLength(1);
    const plansBefore = calls.filter((c) => c.path.endsWith("/plan")).length;
    release();
    // It finished: what is live changed, so this sheet plans again, and its own build can deploy.
    await waitFor(() => expect(screen.queryByTestId("deploy-plan-other-running")).toBeNull());
    await waitFor(() => expect(calls.filter((c) => c.path.endsWith("/plan")).length).toBeGreaterThan(plansBefore));
    await waitFor(() => expect(screen.getByTestId("deploy-plan-reason").textContent).toBe("Deploys revision r10 to Preview."));
    expect(sheet().getAttribute("data-state")).toBe("ready");
  });

  it("shows the no-op, hot-apply and promoted-build notes, and the account plan (never a blocker)", async () => {
    signIn("owner");
    route(
      "POST",
      "/api/projects/acme/environments/preview/plan",
      planBody({
        secrets: [],
        blockers: [],
        action: "hot_apply_graphs",
        accountPlan: {
          plan: "workers-paid",
          summary: "This account is on Workers Paid.",
          suggestions: [{ brick: "core-auth", setting: "authProfile", suggest: "paid", message: "you can set authProfile: paid to allow passwords" }],
        },
      }),
    );
    // Story 11.4: Production's plan is of the build Preview runs (the server plans it so), and says so.
    const PREVIEW_BUILD = "prev99887766aabbccdd";
    // The head is r9; Preview runs r8's build, which is what the promote ships: the plan says r8.
    const productionPlan = planBody({ secrets: [], blockers: [], envName: "production", revision: 8, reusedCachedBuild: true, promotedFromEnv: "preview" });
    route("POST", "/api/projects/acme/environments/production/plan", { ...productionPlan, worker: { ...productionPlan.worker, nextBuildHash: PREVIEW_BUILD } });
    route(
      "POST",
      "/api/projects/acme/environments/production/promote",
      // The promote records and answers Preview's revision (r8), the one its build was made from.
      deployedBody({ envName: "production", revision: 8, promotedFromEnv: "preview", buildHash: PREVIEW_BUILD }),
    );
    renderSheet();
    expect((await screen.findByTestId("deploy-plan-hot-apply")).textContent).toContain("Live without redeploy");
    expect(screen.getByTestId("deploy-plan-account-plan").textContent).toContain("This account is on Workers Paid.");
    expect(screen.getByTestId("deploy-plan-account-plan-suggestion-core-auth").textContent).toContain("you can set authProfile: paid to allow passwords");
    expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(false);
    cleanup();

    renderSheet({ envName: "production" });
    // The note names exactly the build Preview runs (the plan's), not the head revision's.
    expect((await screen.findByTestId("deploy-plan-reused-build")).textContent).toBe(
      `Promotes Preview's build ${PREVIEW_BUILD.slice(0, 12)}. Nothing is rebuilt.`,
    );
    // Every revision the sheet shows for this plan is Preview's (r8), never the head's
    await waitFor(() => expect(screen.getByTestId("deploy-plan-reason").textContent).toBe("Deploys revision r8 to Production."));
    expect(screen.getByTestId("download-openapi-btn").getAttribute("data-openapi-url")).toBe("/api/projects/acme/openapi.json?rev=8");
    expect(sheet().textContent).not.toContain("r9");
    fireEvent.click(screen.getByTestId("deploy-plan-deploy"));
    await waitFor(() => expect(sheet().getAttribute("data-state")).toBe("deployed"));
    expect(screen.getByTestId("deploy-plan-progress").textContent).toContain(
      `Production now runs revision r8, promoted from Preview's build ${PREVIEW_BUILD.slice(0, 12)}.`,
    );
    expect(calls.some((c) => c.path.endsWith("/production/promote"))).toBe(true);
    cleanup();

    // Nothing on Preview yet: a cached build of the head revision is not "Preview's build".
    route("POST", "/api/projects/acme/environments/production/plan", planBody({ secrets: [], blockers: [], envName: "production", reusedCachedBuild: true }));
    renderSheet({ envName: "production" });
    await waitFor(() => expect(sheet().getAttribute("data-state")).toBe("ready"));
    expect(screen.queryByTestId("deploy-plan-reused-build")).toBeNull();
    // Story 14.15: there is nothing to promote then, and the sheet says so before the button is used.
    await waitFor(() => expect(screen.getByTestId("deploy-plan-reason").textContent).toContain("Nothing is on Preview yet. Deploy Preview first"));
    expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(true);
  });

  it("Story 14.43: a promotion says that the draft is newer and is not part of it", async () => {
    const plan = planBody({ secrets: [], blockers: [], envName: "production", revision: 8, promotedFromEnv: "preview" });
    route("POST", "/api/projects/acme/environments/production/plan", { ...plan, headRevision: 9 });
    renderSheet({ envName: "production" });
    expect((await screen.findByTestId("deploy-plan-draft-ahead")).textContent).toBe(
      "Your draft is at r9. Its changes since r8 are not part of this: deploy Preview first to promote them.",
    );
    cleanup();

    route("POST", "/api/projects/acme/environments/production/plan", { ...plan, headRevision: 8 });
    renderSheet({ envName: "production" });
    await screen.findByTestId("deploy-plan-reused-build");
    expect(screen.queryByTestId("deploy-plan-draft-ahead")).toBeNull();
  });

  it("two clicks on Deploy in the same tick start one deploy", async () => {
    signIn("owner");
    route("POST", "/api/projects/acme/environments/preview/plan", planBody({ secrets: [], blockers: [] }));
    route("POST", "/api/projects/acme/environments/preview/deploy", deployedBody());
    renderSheet();
    await waitFor(() => expect(screen.getByTestId("deploy-plan-reason").textContent).toBe("Deploys revision r9 to Preview."));
    const button = screen.getByTestId("deploy-plan-deploy");
    act(() => {
      button.click();
      button.click();
    });
    await waitFor(() => expect(sheet().getAttribute("data-state")).toBe("deployed"));
    expect(calls.filter((c) => c.path.endsWith("/deploy"))).toHaveLength(1);
  });

  it("a deploy refused for a major after the data confirm is not resent with it once the box is unticked", async () => {
    signIn("owner");
    const warnings = [{ migrationName: "9901_drop.sql", statement: "DROP TABLE t", kind: "drop_table", affectedTable: "t", message: "Drops t" }];
    const base = planBody({ secrets: [], blockers: [] });
    route("POST", "/api/projects/acme/environments/preview/plan", { ...base, d1: { ...base.d1, destructiveWarnings: warnings } });
    route("POST", "/api/projects/acme/environments/preview/deploy", (body: unknown) =>
      ((body as { acknowledgeUpgrades?: string[] }).acknowledgeUpgrades ?? []).length === 2
        ? { status: 200, body: deployedBody() }
        : { status: 422, body: { ok: false, ...majorRefusal(MAJORS) } },
    );
    renderSheet();
    const box = await screen.findByTestId("destructive-migration-confirm-checkbox");
    fireEvent.click(box);
    await waitFor(() => expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(false));
    fireEvent.click(screen.getByTestId("deploy-plan-deploy"));
    await screen.findByTestId("deploy-plan-upgrade-ack");
    expect(calls.filter((c) => c.path.endsWith("/deploy")).at(-1)?.body).toMatchObject({
      confirmDestructive: true,
      confirmedMigrationNames: ["9901_drop.sql"],
    });

    // Unticked: the acknowledgement can't send the deploy, and says why.
    fireEvent.click(screen.getByTestId("destructive-migration-confirm-checkbox"));
    expect(screen.getByTestId("destructive-migration-confirm-checkbox").getAttribute("aria-checked")).toBe("false");
    for (const m of MAJORS) fireEvent.click(screen.getByTestId(`deploy-plan-upgrade-ack-checkbox-${m.brick}`));
    const confirm = screen.getByTestId("deploy-plan-upgrade-ack-confirm");
    expect(isDisabled(confirm)).toBe(true);
    expect(screen.getByTestId("deploy-plan-upgrade-ack").textContent).toContain(PLAN_SHEET_COPY.destructive.reason);
    fireEvent.click(confirm);
    expect(calls.filter((c) => c.path.endsWith("/deploy"))).toHaveLength(1);

    // Ticked again: sent with the confirm as the box now shows it.
    fireEvent.click(screen.getByTestId("destructive-migration-confirm-checkbox"));
    fireEvent.click(screen.getByTestId("deploy-plan-upgrade-ack-confirm"));
    await waitFor(() => expect(sheet().getAttribute("data-state")).toBe("deployed"));
    expect(calls.filter((c) => c.path.endsWith("/deploy")).at(-1)?.body).toEqual({
      orgId: "org_1",
      acknowledgeUpgrades: ["brick-a@2", "brick-b@4"],
      confirmDestructive: true,
      confirmedMigrationNames: ["9901_drop.sql"],
    });
  });

  it("a sheet that follows a deploy started elsewhere shows that deploy's data confirm in the box", async () => {
    signIn("owner");
    const warnings = [{ migrationName: "9901_drop.sql", statement: "DROP TABLE t", kind: "drop_table", affectedTable: "t", message: "Drops t" }];
    const base = planBody({ secrets: [], blockers: [] });
    route("POST", "/api/projects/acme/environments/preview/plan", { ...base, d1: { ...base.d1, destructiveWarnings: warnings } });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    route("POST", "/api/projects/acme/environments/preview/deploy", async () => {
      await gate;
      return { status: 422, body: { ok: false, ...majorRefusal(MAJORS) } };
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const props: DeployPlanSheetProps = { open: true, project: "acme", orgId: "org_1", envName: "preview", onClose: vi.fn(), onFix: vi.fn() };
    const view = render(
      <QueryClientProvider client={client}>
        <DeployPlanSheet key="first" {...props} />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByTestId("destructive-migration-confirm-checkbox"));
    await waitFor(() => expect(isDisabled(screen.getByTestId("deploy-plan-deploy"))).toBe(false));
    fireEvent.click(screen.getByTestId("deploy-plan-deploy"));
    await waitFor(() => expect(sheet().getAttribute("data-state")).toBe("deploying"));
    view.rerender(<QueryClientProvider client={client}>{null}</QueryClientProvider>);
    view.rerender(
      <QueryClientProvider client={client}>
        <DeployPlanSheet key="second" {...props} />
      </QueryClientProvider>,
    );
    release();
    await screen.findByTestId("deploy-plan-upgrade-ack");
    // The box shows the confirm that deploy carried, and the resend sends exactly that.
    await waitFor(() => expect(screen.getByTestId("destructive-migration-confirm-checkbox").getAttribute("aria-checked")).toBe("true"));
    for (const m of MAJORS) fireEvent.click(screen.getByTestId(`deploy-plan-upgrade-ack-checkbox-${m.brick}`));
    route("POST", "/api/projects/acme/environments/preview/deploy", deployedBody());
    fireEvent.click(screen.getByTestId("deploy-plan-upgrade-ack-confirm"));
    await waitFor(() => expect(calls.filter((c) => c.path.endsWith("/deploy"))).toHaveLength(2));
    expect(calls.filter((c) => c.path.endsWith("/deploy")).at(-1)?.body).toMatchObject({
      confirmDestructive: true,
      confirmedMigrationNames: ["9901_drop.sql"],
    });
  });

  it("downloads the OpenAPI file of the plan's revision", async () => {
    signIn("owner");
    route("POST", "/api/projects/acme/environments/preview/plan", planBody({ secrets: [], blockers: [] }));
    route("GET", "/api/projects/acme/openapi.json", { openapi: "3.1.0" });
    renderSheet();
    const button = await screen.findByTestId("download-openapi-btn");
    expect(button.getAttribute("data-openapi-url")).toBe("/api/projects/acme/openapi.json?rev=9");
    fireEvent.click(button);
    await waitFor(() => expect(calls.some((c) => c.method === "GET" && c.path === "/api/projects/acme/openapi.json")).toBe(true));
    expect(screen.queryByTestId("deploy-plan-openapi-error")).toBeNull();
  });

  it("opens at its Upgrades when asked: the review is shown and focused once it has loaded", async () => {
    signIn("owner");
    route("POST", "/api/projects/acme/environments/preview/plan", planBody({ secrets: [], blockers: [] }));
    route("GET", "/api/projects/acme/environments/preview/upgrades", {
      project: "acme",
      envName: "preview",
      upgradeAvailable: true,
      highest: "minor",
      bricks: [{ id: "credit-wallet", from: "2.0.0", to: "2.1.0", kind: "minor" }],
      requiresAcknowledgement: [],
      review: {
        bricks: [
          {
            id: "credit-wallet",
            from: "2.0.0",
            to: "2.1.0",
            kind: "minor",
            acknowledgement: null,
            changelog: [{ version: "2.1.0", notes: "<b>bold</b> stays text" }],
            migrations: [],
            settings: [],
            settingErrors: [],
          },
        ],
      },
    });
    renderSheet({ section: "upgrades" });
    const review = await screen.findByTestId("deploy-plan-upgrade-review");
    await waitFor(() => expect(review.contains(document.activeElement)).toBe(true));
    expect(screen.getByTestId("deploy-plan-review-upgrade-toggle").getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("deploy-plan-upgrade-review-version-credit-wallet").textContent).toBe("credit-wallet: 2.0.0 → 2.1.0 (minor)");
    expect(review.querySelector("b")).toBeNull();
    // Folded away and back.
    fireEvent.click(screen.getByTestId("deploy-plan-review-upgrade-toggle"));
    expect(screen.queryByTestId("deploy-plan-upgrade-review")).toBeNull();
    fireEvent.click(screen.getByTestId("deploy-plan-review-upgrade-toggle"));
    expect(screen.getByTestId("deploy-plan-upgrade-review")).toBeDefined();
  });

  it("shows a refused plan in plain words with Try again", async () => {
    signIn("owner");
    route("POST", "/api/projects/acme/environments/preview/plan", { error: { code: "DEPLOY_TARGET_NOT_CONNECTED", message: "no target" } }, 400);
    renderSheet();
    const error = await screen.findByTestId("deploy-plan-error");
    expect(error.textContent).toContain("No Cloudflare account is connected for this environment.");
    expect(within(error).getByRole("button", { name: "Try again" })).toBeDefined();
  });

  it("opens a readiness need's fix", async () => {
    signIn("owner");
    route(
      "POST",
      "/api/projects/acme/environments/preview/plan",
      planBody({
        secrets: [],
        blockers: [{ code: "READINESS_NOT_READY", message: "m", remediation: "r" }],
        preflight: {
          tokenPermissions: { ok: true, accountId: "acct", accountName: "Acme", tokenRef: "tok_1", scopes: [] },
          readiness: { ok: false, ready: false, issues: [{ code: "INVALID_BRICK_CONFIG", message: "bad", path: "bricks.credit-wallet.config" }] },
          secrets: { ok: true, items: [] },
        },
      }),
    );
    const props = renderSheet();
    fireEvent.click(await screen.findByRole("button", { name: "Open the settings" }));
    expect(props.onFix).toHaveBeenCalledWith({ to: "/p/$project/bricks/$brickId", params: { project: "acme", brickId: "credit-wallet" }, search: {} });
  });

  it("shows no token line for the sandbox", async () => {
    signIn("owner");
    renderSheet({ envName: "sandbox" });
    expect(sheet().getAttribute("data-env")).toBe("sandbox");
    expect(screen.getByTestId("deploy-plan-sandbox-note").textContent).toContain("Studio doesn't plan sandbox deploys");
    expect(screen.queryByTestId("deploy-plan-token-line")).toBeNull();
    expect(calls.some((c) => c.path.includes("cloudflare-tokens") || c.path.endsWith("/plan"))).toBe(false);
  });

  it("asks for the role: a viewer's Deploy and fixes are disabled with the reason", async () => {
    signIn("viewer");
    route("POST", "/api/projects/acme/environments/preview/plan", planBody({ secrets: [], blockers: [] }));
    renderSheet();
    await waitFor(() => expect(sheet().getAttribute("data-state")).toBe("ready"));
    expect(screen.getByTestId("deploy-plan-reason").textContent).toBe("Viewers can't deploy. Ask an owner, admin or builder.");
    fireEvent.click(screen.getByTestId("deploy-plan-deploy"));
    expect(calls.some((c) => c.path.endsWith("/deploy"))).toBe(false);
  });
});
