import { computeSemanticDiff, createEmptyBlueprint } from "@tangebricks/blueprint";
import type { BlueprintState } from "@tangebricks/blueprint";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Outlet, RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PhoneHistory } from "../src/phone/history/index.tsx";
import { useStudioStore } from "../src/store.ts";
import type { StudioOrgRole } from "../src/types.ts";

// Story 12.9: the phone History (read-only, AD-12) from the same timeline hook as the desktop page. The timeline with a
// change, an accepted suggestion and a deploy, its filters as links in the URL, a revision as its own screen (what it
// changed, and Open on desktop where the desktop has Undo or Revert to this), a deploy's screen, an unknown revision, the
// empty, error and filtered-empty states, and a viewer. No control in the page but Retry (a refetch).

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

const REVISIONS = [
  {
    revision: 3,
    parentRevision: 2,
    author: { type: "human", id: "usr_1" },
    summary: "",
    semanticHash: "h3",
    createdAt: ago(1),
    ops: [{ opId: "o3", type: "add_entity", entity: { name: "customers", fields: [] } }],
  },
  {
    revision: 2,
    parentRevision: 1,
    author: { type: "agent", id: "agent:claude-desktop", client: "Claude Desktop" },
    summary: "Accepted: add the billing workflow",
    semanticHash: "h2",
    createdAt: ago(10),
    ops: [{ opId: "o2", type: "add_workflow", workflow: { id: "wf-billing", name: "Billing", nodes: [], edges: [] } }],
  },
  {
    revision: 1,
    parentRevision: 0,
    author: { type: "human", id: "usr_1" },
    summary: "",
    semanticHash: "h1",
    createdAt: ago(20),
    ops: [{ opId: "o1", type: "add_entity", entity: { name: "invoices", fields: [] } }],
  },
];

const DEPLOY = {
  id: "deploy_dep_1",
  type: "deploy",
  action: "environment.deploy",
  project: "acme",
  revision: 2,
  timestamp: ago(5),
  actor: { type: "agent", id: "agent:claude-desktop", displayId: "Claude Desktop", client: "Claude Desktop" },
  details: { deployId: "dep_1", env: "preview", status: "succeeded" },
};

function withTable(name: string): BlueprintState {
  const empty = createEmptyBlueprint("acme");
  return { ...empty, entities: [{ name, fields: [], workspaceScoped: false }] } as unknown as BlueprintState;
}

function mockApi(api: { empty?: boolean; timelineFails?: boolean } = {}) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url.includes("/diff"))
      return json({ project: "acme", fromRevision: 2, toRevision: 3, diff: computeSemanticDiff(createEmptyBlueprint("acme"), withTable("customers")) });
    if (url.includes("/revisions")) {
      if (api.timelineFails) return json({ error: { code: "INTERNAL_ERROR", message: "boom" } }, 500);
      return json({ revisions: api.empty ? [] : REVISIONS, hasMore: false });
    }
    if (url.includes("/activity")) return json({ events: api.empty ? [] : [DEPLOY] });
    return json({});
  });
}

function signInAs(role: StudioOrgRole) {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "a@example.com", name: "A" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
    activeProjectId: "acme",
    currentRevision: 3,
  });
}

function renderAt(url: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = () => (
    <div data-testid="phone-page">
      <PhoneHistory project="acme" />
    </div>
  );
  const rootRoute = createRootRoute({
    component: () => (
      <QueryClientProvider client={client}>
        <Outlet />
      </QueryClientProvider>
    ),
  });
  const pass = (search: Record<string, unknown>) => search;
  const history = createRoute({ getParentRoute: () => rootRoute, path: "/p/$project/history", component: page, validateSearch: pass });
  const revision = createRoute({ getParentRoute: () => rootRoute, path: "/p/$project/history/$revision", component: page, validateSearch: pass });
  const other = createRoute({ getParentRoute: () => rootRoute, path: "$", component: () => <p>elsewhere</p> });
  const router = createRouter({
    routeTree: rootRoute.addChildren([history, revision, other]),
    history: createMemoryHistory({ initialEntries: [url] }),
  });
  render(<RouterProvider router={router as never} />);
  return router;
}

/** Every control in the page area that is not a Retry: the phone shows no state-changing action. */
function actions(): Element[] {
  return [...screen.getByTestId("phone-page").querySelectorAll("button, input, select, textarea, [role=button], [role=switch], [role=checkbox]")].filter(
    (el) => el.getAttribute("data-phone-action") !== "retry",
  );
}

describe("the phone History", () => {
  it("lists changes, the accepted suggestion and the deploy, newest first, each a link; filters are links in the URL", async () => {
    signInAs("owner");
    mockApi();
    const router = renderAt("/p/acme/history");
    const deploy = await screen.findByTestId("phone-history-row-deploy:dep_1");
    expect(deploy.getAttribute("data-kind")).toBe("deploy");
    expect(within(deploy).getByRole("link").textContent).toBe("Deployed revision 2 to preview");
    expect(within(deploy).getByRole("link").getAttribute("href")).toBe("/p/acme/history?deploy=dep_1");
    const accepted = screen.getByTestId("phone-history-row-rev:2");
    expect(accepted.textContent).toContain("Claude Desktop");
    expect(within(accepted).getByRole("link").getAttribute("href")).toBe("/p/acme/history/2");
    const ids = [...screen.getByRole("list", { name: "Changes and deploys" }).querySelectorAll("li")].map((li) => li.getAttribute("data-testid"));
    expect(ids).toEqual(["phone-history-row-rev:3", "phone-history-row-deploy:dep_1", "phone-history-row-rev:2", "phone-history-row-rev:1"]);
    expect(actions()).toEqual([]);
    expect(screen.queryByText(/Undo this change|Revert to this|Roll back/)).toBeNull();

    // A filter is a link that puts the filter in the URL; the chosen one is marked.
    fireEvent.click(within(screen.getByRole("list", { name: "Type" })).getByRole("link", { name: "Deploys" }));
    await waitFor(() => expect(router.state.location.search).toEqual({ type: "deploys" }));
    await waitFor(() => expect(screen.queryByTestId("phone-history-row-rev:3")).toBeNull());
    expect(screen.getByTestId("phone-history-row-deploy:dep_1")).toBeDefined();
    expect(
      within(screen.getByRole("list", { name: "Type" }))
        .getByRole("link", { name: "Deploys" })
        .getAttribute("aria-current"),
    ).toBe("page");
    expect(
      within(screen.getByRole("list", { name: "Type" }))
        .getByRole("link", { name: "All" })
        .getAttribute("aria-current"),
    ).toBeNull();
    expect(
      within(screen.getByRole("list", { name: "Author" }))
        .getByRole("link", { name: "You" })
        .getAttribute("href"),
    ).toBe("/p/acme/history?type=deploys&author=user%3Ausr_1");
  });

  it("opens a revision as its own screen: what it changed, and Open on desktop in place of Undo; Back keeps the filters", async () => {
    signInAs("owner");
    mockApi();
    const router = renderAt("/p/acme/history/3?since=7d");
    const screenEl = await screen.findByTestId("phone-history-revision");
    expect(screenEl.getAttribute("data-revision")).toBe("3");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toMatch(/customers/i);
    await waitFor(() => expect(screen.getByTestId("phone-history-diff").textContent).toContain("Adds the table Customers."));
    expect(screen.getByTestId("phone-history-on-desktop").textContent).toContain("Undoing this change is done on a computer");
    expect(screen.getByText("Latest")).toBeDefined();
    expect(actions()).toEqual([]);
    expect(screen.getByTestId("phone-history-back").getAttribute("href")).toBe("/p/acme/history?since=7d");
    fireEvent.click(screen.getByTestId("phone-history-back"));
    await waitFor(() => expect(router.state.location.pathname).toBe("/p/acme/history"));
    await screen.findByTestId("phone-history");
  });

  it("an older revision says going back is done on a computer", async () => {
    signInAs("owner");
    mockApi();
    renderAt("/p/acme/history/1");
    await screen.findByTestId("phone-history-revision");
    expect(screen.getByTestId("phone-history-on-desktop").textContent).toContain("Going back to this revision");
    expect(screen.queryByText("Latest")).toBeNull();
  });

  it("opens a deploy with where it went and a link to its revision", async () => {
    signInAs("owner");
    mockApi();
    renderAt("/p/acme/history?deploy=dep_1");
    const deploy = await screen.findByTestId("phone-history-deploy");
    expect(deploy.textContent).toContain("To preview");
    expect(screen.getByTestId("phone-history-show-revision").getAttribute("href")).toBe("/p/acme/history/2");
    expect(actions()).toEqual([]);
  });

  it("says a revision the timeline doesn't have no longer exists", async () => {
    signInAs("owner");
    mockApi();
    renderAt("/p/acme/history/42");
    expect((await screen.findByTestId("phone-history-missing")).textContent).toContain("This change no longer exists.");
  });

  it("teaches an empty project, and a filter matching nothing offers Clear filters as a link", async () => {
    signInAs("owner");
    mockApi({ empty: true });
    renderAt("/p/acme/history");
    expect((await screen.findByTestId("phone-history-empty")).textContent).toContain("Every change to your app and every deploy shows here.");
    cleanup();
    mockApi({ empty: true });
    renderAt("/p/acme/history?type=deploys");
    await screen.findByTestId("phone-history-empty");
    expect(screen.getByTestId("phone-history-clear").getAttribute("href")).toBe("/p/acme/history");
  });

  it("shows the error with Retry, which reads the timeline again", async () => {
    signInAs("owner");
    const fetch = mockApi({ timelineFails: true });
    renderAt("/p/acme/history");
    const retry = await screen.findByRole("button", { name: /Try again/ });
    expect(retry.getAttribute("data-phone-action")).toBe("retry");
    expect(screen.getByTestId("phone-history-timeline").textContent).toContain("Studio couldn't load the history.");
    expect(actions()).toEqual([]);
    const before = fetch.mock.calls.filter(([u]) => String(u).includes("/revisions")).length;
    fireEvent.click(retry);
    await waitFor(() => expect(fetch.mock.calls.filter(([u]) => String(u).includes("/revisions")).length).toBeGreaterThan(before));
  });

  it("shows a viewer the same read-only timeline, and retention as Open on desktop", async () => {
    signInAs("viewer");
    mockApi();
    renderAt("/p/acme/history");
    await screen.findByTestId("phone-history-row-rev:3");
    expect(within(screen.getByTestId("phone-history-retention")).getByRole("link").getAttribute("href")).toBe("/p/acme/settings?section=retention");
    expect(actions()).toEqual([]);
  });
});
