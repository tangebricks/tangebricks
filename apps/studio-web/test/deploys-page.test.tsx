// Story 11.1: the Deploys page on the new shell. Three environment cards from the environments API (health from the
// health API), the deploy history of the environment in the URL from the deployments API, Deploy through the shell's
// deploy entry point, the viewer's lock, and the loading, error and partial states.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_VIEW, registerStudioNavigator } from "../src/navigation.ts";
import type { StudioView } from "../src/navigation.ts";
import { DeploysPage } from "../src/pages/deploys/index.tsx";
import { OPEN_DEPLOY_EVENT } from "../src/shell/open-deploy.ts";
import type { OpenDeployDetail } from "../src/shell/open-deploy.ts";
import { useStudioStore } from "../src/store.ts";

const now = Date.now();
const iso = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();

const deployment = (deployId: string, versionNumber: number, revision: number, action = "deploy") => ({
  deployId,
  versionNumber,
  versionLabel: `v${versionNumber}`,
  projectId: "acme-saas",
  orgId: "org_1",
  envName: "production",
  revision,
  buildHash: "b",
  codeHash: "c",
  graphHash: "g",
  action,
  status: "succeeded",
  reusedCachedBuild: false,
  liveWithoutRedeploy: false,
  noChanges: false,
  rollbackFromDeploymentId: null,
  workerUrl: "",
  versionId: "",
  databaseId: "",
  actorId: "usr_1",
  createdAt: iso(versionNumber === 2 ? 5 : 120),
});

const env = (envName: "preview" | "production", deployedRev: number | null, deployments: unknown[] = []) => ({
  projectId: "acme-saas",
  orgId: "org_1",
  envName,
  target: { type: "byoc", accountId: "acct", tokenRef: "tok", envName },
  accountName: "Acme",
  deployedRev,
  currentRev: 9,
  buildHash: null,
  codeHash: null,
  graphHash: null,
  deployedAt: deployedRev === null ? null : iso(5),
  deployments,
  status: "active",
  updatedAt: iso(5),
});

const PRODUCTION_HISTORY = [deployment("dep_2", 2, 7, "promote"), deployment("dep_1", 1, 5)];

type Answer = { status: number; body: unknown };
let answers: Record<string, Answer> = {};
let requested: string[] = [];
const fetchBefore = globalThis.fetch;

function answer(path: string, body: unknown, status = 200) {
  answers[path] = { status, body };
}

function defaultAnswers() {
  answers = {};
  answer("/api/projects/acme-saas/environments", {
    project: "acme-saas",
    orgId: "org_1",
    activeToken: null,
    environments: [env("production", 7, PRODUCTION_HISTORY), env("preview", 9, [deployment("dep_p", 1, 9)])],
    sandbox: null,
  });
  answer("/api/projects/acme-saas/environments/production/health", {
    window: "24h",
    generatedAt: iso(0),
    requestCount: 300,
    error5xxCount: 0,
    workflows: { totalRuns: 4, succeededRuns: 4, failedRuns: 0 },
  });
  answer("/api/projects/acme-saas/environments/preview/health", {
    window: "24h",
    generatedAt: iso(0),
    requestCount: 0,
    error5xxCount: 0,
    workflows: { totalRuns: 0, succeededRuns: 0, failedRuns: 0 },
  });
  answer("/api/projects/acme-saas/environments/production/deployments", { project: "acme-saas", envName: "production", deployments: PRODUCTION_HISTORY });
  answer("/api/projects/acme-saas/environments/preview/deployments", { project: "acme-saas", envName: "preview", deployments: [deployment("dep_p", 1, 9)] });
  answer("/api/projects/acme-saas/sandbox", { project: "acme-saas", orgId: "org_1", sandbox: null, lastDeploy: null });
}

function signIn(role: "owner" | "viewer", view: Partial<StudioView> = {}, currentRevision = 9) {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
    projects: [{ project: "acme-saas", orgId: "org_1", revision: 9, semanticHash: "h", updatedAt: iso(0) }],
    activeProjectId: "acme-saas",
    currentRevision,
    activeNav: "deploys",
    view: { ...DEFAULT_VIEW, ...view },
  });
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <DeploysPage />
    </QueryClientProvider>,
  );
}

let navigations: string[] = [];
let unregister: () => void = () => {};

beforeEach(() => {
  defaultAnswers();
  requested = [];
  navigations = [];
  unregister = registerStudioNavigator((href) => navigations.push(href));
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, "http://studio.test");
    requested.push(url.pathname);
    // AD-7: the page's own reads pass react-query's abort signal (the sandbox read is story 8.8's, unchanged; the
    // environments read is shared with the shell's awaited top-bar fetch, so a cancelled refetch must not reject it).
    if (/\/(deployments|health)$/.test(url.pathname)) expect(init?.signal).toBeInstanceOf(AbortSignal);
    const hit = answers[url.pathname];
    if (!hit) return new Promise<Response>(() => {});
    return new Response(JSON.stringify(hit.body), { status: hit.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
});

afterEach(() => {
  unregister();
  cleanup();
  globalThis.fetch = fetchBefore;
});

const card = (envName: string) => screen.getByTestId(`deploys-env-card-${envName}`);

describe("Deploys page (story 11.1)", () => {
  it("shows skeleton cards while the environments load", () => {
    answers = {};
    signIn("owner");
    renderPage();
    expect(screen.getByTestId("view-deploys").getAttribute("data-state")).toBe("loading");
    expect(screen.getByRole("status", { name: "Loading the environments" })).toBeDefined();
  });

  it("shows the three cards with revision, health and meta, and production's history from the deployments API", async () => {
    signIn("owner", { environment: "production" });
    renderPage();
    await waitFor(() => expect(screen.getByTestId("view-deploys").getAttribute("data-state")).toBe("ready"));
    expect(screen.getAllByRole("listitem").map((li) => li.querySelector("h3")?.textContent)).toEqual(["Production", "Preview", "Sandbox"]);
    expect(card("production").getAttribute("data-selected")).toBe("true");
    expect(screen.getByTestId("deploys-env-revision-production").textContent).toBe("r7");
    expect(screen.getByTestId("deploys-env-revision-preview").textContent).toBe("r9");
    expect(screen.getByTestId("deploys-env-revision-sandbox").textContent).toBe("None");
    await waitFor(() => expect(screen.getByTestId("deploys-env-health-production").textContent).toBe("Healthy"));
    await waitFor(() => expect(screen.getByTestId("deploys-env-health-preview").textContent).toBe("No traffic yet"));
    expect(screen.getByTestId("deploys-env-health-sandbox").textContent).toBe("Not deployed");
    expect(within(card("production")).getByText("Deployed 5 min ago · 2 changes not live")).toBeDefined();
    expect(within(card("preview")).getByText("Deployed 5 min ago · Up to date")).toBeDefined();

    const history = screen.getByTestId("deploys-history");
    expect(history.getAttribute("data-env")).toBe("production");
    await waitFor(() => expect(within(history).getAllByRole("row").length).toBe(3));
    const rows = within(history).getAllByRole("row").slice(1);
    expect(rows[0]!.textContent).toContain("v2");
    expect(rows[0]!.textContent).toContain("r7");
    expect(rows[0]!.textContent).toContain("Promote");
    expect(rows[0]!.textContent).toContain("Live");
    expect(rows[0]!.textContent).toContain("You");
    expect(rows[1]!.textContent).toContain("v1");
    expect(requested).toContain("/api/projects/acme-saas/environments/production/deployments");
    expect(requested).not.toContain("/api/projects/acme-saas/environments/preview/deployments");
  });

  it("puts the selected environment in the URL, Preview by omission", async () => {
    signIn("owner", { environment: "production" });
    renderPage();
    await waitFor(() => expect(screen.getByTestId("view-deploys").getAttribute("data-state")).toBe("ready"));
    fireEvent.click(within(card("sandbox")).getByRole("button", { name: "Sandbox" }));
    expect(navigations.at(-1)).toBe("/p/acme-saas/deploys?env=sandbox");
    await waitFor(() => expect(screen.getByTestId("deploys-history").getAttribute("data-env")).toBe("sandbox"));
    expect(await screen.findByText("The sandbox hasn't run yet.")).toBeDefined();
    fireEvent.click(within(card("preview")).getByRole("button", { name: "Preview" }));
    expect(navigations.at(-1)).toBe("/p/acme-saas/deploys");
  });

  it("opens the shell's deploy entry point on the card's environment, and offers Roll back to the deploy before", async () => {
    signIn("owner", { environment: "production" });
    renderPage();
    await waitFor(() => expect(screen.getByTestId("view-deploys").getAttribute("data-state")).toBe("ready"));
    const opened: OpenDeployDetail[] = [];
    const listener = (e: Event) => opened.push((e as CustomEvent<OpenDeployDetail>).detail);
    window.addEventListener(OPEN_DEPLOY_EVENT, listener);
    fireEvent.click(screen.getByTestId("deploys-env-deploy-production"));
    window.removeEventListener(OPEN_DEPLOY_EVENT, listener);
    expect(opened).toEqual([{ project: "acme-saas", envName: "production" }]);
    expect(screen.getByTestId("deploys-env-deploy-production").textContent).toBe("Deploy to Production");
    // Production has a deploy before the live one; Preview has only one.
    expect(screen.getByTestId("deploys-env-rollback-production")).toBeDefined();
    expect(screen.queryByTestId("deploys-env-rollback-preview")).toBeNull();
  });

  it("shows a viewer the lock and the reason, and no Deploy or Roll back anywhere", async () => {
    signIn("viewer", { environment: "production" });
    renderPage();
    await waitFor(() => expect(screen.getByTestId("view-deploys").getAttribute("data-state")).toBe("ready"));
    expect(screen.getByTestId("deploys-read-only").textContent).toBe("Viewers can't deploy. Ask an owner, admin or builder.");
    expect(screen.queryByTestId("deploys-env-deploy-production")).toBeNull();
    expect(screen.queryByTestId("deploys-env-rollback-production")).toBeNull();
    const history = screen.getByTestId("deploys-history");
    await waitFor(() => expect(within(history).getAllByRole("row").length).toBe(3));
    expect(within(history).queryByRole("button", { name: /More actions|actions for/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Roll back/ })).toBeNull();
  });

  it("teaches what an environment is when nothing was deployed there", async () => {
    answer("/api/projects/acme-saas/environments", { project: "acme-saas", orgId: "org_1", activeToken: null, environments: [], sandbox: null });
    answer("/api/projects/acme-saas/environments/preview/deployments", { project: "acme-saas", envName: "preview", deployments: [] });
    signIn("owner");
    renderPage();
    expect(await screen.findByText("Nothing has been deployed to Preview yet.")).toBeDefined();
    expect(screen.getByTestId("deploys-env-health-production").textContent).toBe("Not deployed");
    expect(requested).not.toContain("/api/projects/acme-saas/environments/production/health");
  });

  it("says why the environments didn't load, with Retry and the code under Details", async () => {
    answer("/api/projects/acme-saas/environments", { error: { code: "PROJECT_NOT_FOUND", message: "nope" } }, 404);
    signIn("owner");
    renderPage();
    await waitFor(() => expect(screen.getByTestId("view-deploys").getAttribute("data-state")).toBe("error"));
    expect(screen.getByRole("button", { name: "Try again" })).toBeDefined();
    expect(screen.getByText(/PROJECT_NOT_FOUND/)).toBeDefined();
  });

  it("shows the rest when an environment's health didn't load, with a callout naming it", async () => {
    answer("/api/projects/acme-saas/environments/production/health", { error: { code: "NOT_CONFIGURED", message: "no secret" } }, 503);
    signIn("owner");
    renderPage();
    await waitFor(() => expect(screen.getByTestId("deploys-partial").textContent).toContain("Production's health didn't load."));
    expect(screen.getByTestId("deploys-env-health-production").textContent).toBe("Health unknown");
    expect(screen.getByTestId("deploys-env-revision-production").textContent).toBe("r7");
  });

  it("counts a save the environments answer hasn't seen yet: the store's revision is ahead, so Preview is not up to date", async () => {
    // The environments answer still says r9 (it refreshes on deploy frames); a save since moved the project to r10.
    signIn("owner", {}, 10);
    renderPage();
    await waitFor(() => expect(screen.getByTestId("view-deploys").getAttribute("data-state")).toBe("ready"));
    expect(within(card("preview")).getByText("Deployed 5 min ago · 1 change not live")).toBeDefined();
    expect(within(card("preview")).queryByText(/Up to date/)).toBeNull();
    expect(within(card("production")).getByText("Deployed 5 min ago · 3 changes not live")).toBeDefined();
  });

  it("marks no sandbox deploy Live once the sandbox expired, and the card and the history read the same sandbox", async () => {
    const sandbox = (status: "active" | "expired") => ({
      sandboxId: "sbx_1",
      projectId: "acme-saas",
      orgId: "org_1",
      status,
      previewUrl: "",
      buildHash: "b",
      codeHash: "c",
      graphHash: "g",
      revision: 8,
      deployedRev: 8,
      createdAt: iso(60),
    });
    // The environments answer is older (still active); the sandbox API says it expired since.
    answer("/api/projects/acme-saas/environments", {
      project: "acme-saas",
      orgId: "org_1",
      activeToken: null,
      environments: [env("production", 7, PRODUCTION_HISTORY), env("preview", 9, [deployment("dep_p", 1, 9)])],
      sandbox: sandbox("active"),
    });
    answer("/api/projects/acme-saas/sandbox", {
      project: "acme-saas",
      orgId: "org_1",
      sandbox: sandbox("expired"),
      lastDeploy: {
        deployId: "sbxdep_1",
        status: "succeeded",
        startedAt: iso(61),
        finishedAt: iso(60),
        failedAt: null,
        durationMs: 1000,
        errorCode: null,
        steps: [],
      },
    });
    signIn("owner", { environment: "sandbox" });
    renderPage();
    const history = await screen.findByTestId("deploys-history");
    await waitFor(() => expect(within(history).getAllByRole("row").length).toBe(2));
    const row = within(history).getAllByRole("row")[1]!;
    expect(row.textContent).toContain("Succeeded");
    expect(row.textContent).not.toContain("Live");
    await waitFor(() => expect(screen.getByTestId("deploys-env-health-sandbox").textContent).toBe("Expired"));
  });
});
