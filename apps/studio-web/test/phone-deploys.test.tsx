import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Outlet, RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PhoneDeploys } from "../src/phone/deploys/index.tsx";
import { useStudioStore } from "../src/store.ts";
import type { StudioOrgRole } from "../src/types.ts";

// Story 12.13: the phone Deploys (read-only, AD-12) from the same environments, health, deployments and sandbox hooks as
// the desktop page. The three cards stacked (health word, revision, meta line), the history of the environment in `?env=`
// (Preview when omitted), the environment switched by a link, never deployed, a failed environments read (Retry), a
// failed health read (partial), a failed history read, and a viewer. No control in the page but Retry.

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const iso = (minAgo: number) => new Date(Date.now() - minAgo * 60_000).toISOString();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const deployment = (deployId: string, versionNumber: number, revision: number, envName: "preview" | "production", action = "deploy") => ({
  deployId,
  versionNumber,
  versionLabel: `v${versionNumber}`,
  projectId: "acme",
  orgId: "org_1",
  envName,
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
  createdAt: iso(versionNumber * 10),
});

const env = (envName: "preview" | "production", deployedRev: number | null, deployments: unknown[] = []) => ({
  projectId: "acme",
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

const PRODUCTION = [deployment("dep_2", 2, 7, "production", "promote"), deployment("dep_1", 1, 5, "production")];
const PREVIEW = [deployment("dep_p", 1, 9, "preview")];

interface Api {
  neverDeployed?: boolean;
  environmentsFails?: boolean;
  healthFails?: boolean;
  historyFails?: boolean;
}

function mockApi(api: Api = {}) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const path = new URL(String(input), "http://studio.test").pathname;
    const boom = () => json({ error: { code: "INTERNAL_ERROR", message: "boom" } }, 500);
    if (path.endsWith("/health")) {
      if (api.healthFails) return boom();
      return json({ window: "24h", generatedAt: iso(0), requestCount: 300, error5xxCount: 0, workflows: { totalRuns: 4, succeededRuns: 4, failedRuns: 0 } });
    }
    if (path.endsWith("/production/deployments")) return api.historyFails ? boom() : json({ deployments: api.neverDeployed ? [] : PRODUCTION });
    if (path.endsWith("/preview/deployments")) return api.historyFails ? boom() : json({ deployments: api.neverDeployed ? [] : PREVIEW });
    if (path.endsWith("/environments")) {
      if (api.environmentsFails) return boom();
      return json({
        environments: api.neverDeployed ? [env("production", null), env("preview", null)] : [env("production", 7, PRODUCTION), env("preview", 9, PREVIEW)],
        sandbox: null,
      });
    }
    if (path.endsWith("/sandbox")) return json({ sandbox: null, lastDeploy: null });
    return json({});
  });
}

function signInAs(role: StudioOrgRole) {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "a@example.com", name: "A" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
    activeProjectId: "acme",
    currentRevision: 9,
  });
}

function renderAt(url: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const rootRoute = createRootRoute({
    component: () => (
      <QueryClientProvider client={client}>
        <Outlet />
      </QueryClientProvider>
    ),
  });
  const deploys = createRoute({
    getParentRoute: () => rootRoute,
    path: "/p/$project/deploys",
    validateSearch: (search: Record<string, unknown>) => search,
    component: () => (
      <div data-testid="phone-page">
        <PhoneDeploys project="acme" />
      </div>
    ),
  });
  const router = createRouter({ routeTree: rootRoute.addChildren([deploys]), history: createMemoryHistory({ initialEntries: [url] }) });
  render(<RouterProvider router={router as never} />);
  return router;
}

function actions(): Element[] {
  return [...screen.getByTestId("phone-page").querySelectorAll("button, input, select, textarea, [role=button], [role=switch], [role=checkbox]")].filter(
    (el) => el.getAttribute("data-phone-action") !== "retry",
  );
}

describe("the phone Deploys", () => {
  it("stacks the three cards and shows Preview's history; a card's link switches to Production's, in the URL", async () => {
    signInAs("owner");
    mockApi();
    const router = renderAt("/p/acme/deploys");
    await waitFor(() => expect(screen.getByTestId("phone-deploys").getAttribute("data-state")).toBe("ready"));
    expect(screen.getByTestId("phone-deploys-revision-production").textContent).toBe("r7");
    expect(screen.getByTestId("phone-deploys-revision-preview").textContent).toBe("r9");
    // Story 13.5 (audit P2-9): a card that runs nothing says "Not deployed" once: no "None" revision, no repeated meta line.
    expect(screen.queryByTestId("phone-deploys-revision-sandbox")).toBeNull();
    expect(screen.getByTestId("phone-deploys-card-sandbox").textContent).not.toContain("Nothing is deployed here yet");
    expect(screen.getByTestId("phone-deploys-card-sandbox").textContent).toContain("Start one with Try your app on a computer");
    expect(screen.getByTestId("phone-deploys-card-sandbox").textContent).not.toContain("from Overview");
    await waitFor(() => expect(screen.getByTestId("phone-deploys-health-production").textContent).toBe("Healthy"));
    expect(screen.getByTestId("phone-deploys-health-sandbox").textContent).toBe("Not deployed");
    expect(screen.getByTestId("phone-deploys-card-production").textContent).toContain("2 changes not live");
    expect(screen.getByTestId("phone-deploys-card-preview").getAttribute("data-selected")).toBe("true");
    expect(screen.getByTestId("phone-deploys-show-preview").getAttribute("aria-current")).toBe("page");
    expect(screen.getByTestId("phone-deploys-history").getAttribute("data-env")).toBe("preview");
    await screen.findByTestId("phone-deploys-row-dep_p");
    expect(actions()).toEqual([]);
    expect(screen.queryByText(/^Deploy to|^Roll back|^Promote$|^Review$/)).toBeNull();
    expect(screen.getByTestId("phone-deploys-on-desktop").textContent).toContain(
      "Deploying, rolling back, promoting and upgrading bricks are done on a computer",
    );

    fireEvent.click(screen.getByTestId("phone-deploys-show-production"));
    await waitFor(() => expect(router.state.location.search).toEqual({ env: "production" }));
    const history = screen.getByTestId("phone-deploys-history");
    await waitFor(() => expect(history.getAttribute("data-env")).toBe("production"));
    const live = await screen.findByTestId("phone-deploys-row-dep_2");
    expect(live.getAttribute("data-live")).toBe("true");
    expect(live.textContent).toContain("Promote");
    expect(live.textContent).toContain("r7");
    expect(screen.getByTestId("phone-deploys-row-dep_1").getAttribute("data-live")).toBe("false");
    expect(screen.getByTestId("phone-deploys-show-production").getAttribute("aria-current")).toBe("page");
    expect(screen.getByTestId("phone-deploys-show-preview").getAttribute("aria-current")).toBeNull();
    expect(actions()).toEqual([]);
  });

  it("says nothing is deployed yet, and deploying is done on a computer", async () => {
    signInAs("owner");
    mockApi({ neverDeployed: true });
    renderAt("/p/acme/deploys");
    await waitFor(() => expect(screen.getByTestId("phone-deploys").getAttribute("data-state")).toBe("empty"));
    expect(screen.getByTestId("phone-deploys").textContent).toContain("Your app isn't deployed anywhere yet. Deploying is done on a computer.");
    expect(screen.getByTestId("phone-deploys-health-production").textContent).toBe("Not deployed");
    expect((await screen.findByTestId("phone-deploys-history-empty")).textContent).toContain("Nothing has been deployed to Preview yet.");
    expect(actions()).toEqual([]);
  });

  it("shows loading, then the error with Retry when the environments fail", async () => {
    signInAs("owner");
    const fetch = mockApi({ environmentsFails: true });
    renderAt("/p/acme/deploys");
    expect((await screen.findByTestId("phone-deploys")).getAttribute("data-state")).toBe("loading");
    const retry = await screen.findByRole("button", { name: /Try again/ });
    expect(retry.getAttribute("data-phone-action")).toBe("retry");
    expect(screen.getByTestId("phone-deploys").getAttribute("data-state")).toBe("error");
    expect(actions()).toEqual([]);
    const before = fetch.mock.calls.length;
    fireEvent.click(retry);
    await waitFor(() => expect(fetch.mock.calls.length).toBeGreaterThan(before));
  });

  it("says the health is unknown when the health read fails (partial)", async () => {
    signInAs("owner");
    mockApi({ healthFails: true });
    renderAt("/p/acme/deploys?env=production");
    await waitFor(() => expect(screen.getByTestId("phone-deploys-health-production").textContent).toBe("Health unknown"));
    expect(screen.getByTestId("phone-deploys-partial").textContent).toContain("health didn't load");
    expect(screen.getByTestId("phone-deploys-revision-production").textContent).toBe("r7");
  });

  it("keeps the cards when the history fails, with Retry", async () => {
    signInAs("owner");
    mockApi({ historyFails: true });
    renderAt("/p/acme/deploys?env=production");
    const history = await screen.findByTestId("phone-deploys-history");
    await waitFor(() => expect(history.textContent).toContain("Studio couldn't load the Production deploys."));
    expect(
      within(history)
        .getByRole("button", { name: /Try again/ })
        .getAttribute("data-phone-action"),
    ).toBe("retry");
    expect(screen.getByTestId("phone-deploys-card-production")).toBeDefined();
  });

  it("shows a viewer the same read-only page", async () => {
    signInAs("viewer");
    mockApi();
    renderAt("/p/acme/deploys?env=production");
    await screen.findByTestId("phone-deploys-row-dep_2");
    expect(actions()).toEqual([]);
  });
});
