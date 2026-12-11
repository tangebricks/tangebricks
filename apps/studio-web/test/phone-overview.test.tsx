import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory, createRootRoute, createRouter } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PhoneOverview } from "../src/phone/overview/index.tsx";
import { useStudioStore } from "../src/store.ts";
import type { BlueprintState, StudioOrgRole } from "../src/types.ts";

// Story 12.8: the phone Overview (read-only, AD-12) from the same data hooks as the desktop page. Content, empty,
// loading, a failed environments read (Retry is its only control), a failed health read (partial), a failed timeline
// and a viewer. No control in the page but Retry, which the phone route guard allows as a read.

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const blueprint = {
  schemaVersion: 2,
  project: "acme",
  identity: "stub",
  bricks: [{ id: "credit-wallet", config: {} }],
  entities: [{ name: "invoices", fields: [] }],
  workflows: [{ id: "wf-billing", name: "Invoice billing", nodes: [], edges: [] }],
  secretRefs: [],
} as unknown as BlueprintState;

interface Api {
  environmentsFails?: boolean;
  healthFails?: boolean;
  timelineFails?: boolean;
  environments?: unknown;
}

function mockApi(api: Api = {}) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    const boom = () => json({ error: { code: "INTERNAL_ERROR", message: "boom" } }, 500);
    if (url.includes("/health")) {
      if (api.healthFails) return boom();
      return json({
        window: "24h",
        requestCount: 10,
        error5xxCount: 0,
        workflows: { totalRuns: 4, succeededRuns: 2, failedRuns: 2, topFailingWorkflows: [{ workflowId: "wf-billing", failedCount: 2 }] },
      });
    }
    if (url.includes("/environments")) {
      if (api.environmentsFails) return boom();
      return json(api.environments ?? { environments: [{ envName: "preview", deployedRev: 2 }], sandbox: null });
    }
    if (url.includes("/revisions")) {
      if (api.timelineFails) return boom();
      return json({
        revisions: [
          {
            revision: 3,
            parentRevision: 2,
            author: { type: "human", id: "usr_1" },
            summary: "",
            semanticHash: "h",
            createdAt: new Date().toISOString(),
            ops: [{ opId: "o", type: "add_entity", entity: { name: "invoices", fields: [] } }],
          },
        ],
        hasMore: false,
      });
    }
    if (url.includes("/activity")) return json({ events: [] });
    return json({});
  });
}

function signInAs(role: StudioOrgRole, state: BlueprintState | null = blueprint) {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "a@example.com", name: "A" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
    activeProjectId: "acme",
    projectState: state,
    currentRevision: 3,
    readiness: { ready: false, needs: [{ code: "MISSING_CAPABILITY_PROVIDER", message: "needs payments", path: "bricks.credit-wallet.requires.payments" }] },
  });
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const rootRoute = createRootRoute({
    component: () => (
      <QueryClientProvider client={client}>
        <div data-testid="phone-page">
          <PhoneOverview project="acme" />
        </div>
      </QueryClientProvider>
    ),
  });
  const router = createRouter({ routeTree: rootRoute, history: createMemoryHistory({ initialEntries: ["/p/acme/overview"] }) });
  render(<RouterProvider router={router as never} />);
  return router;
}

/** Every control in the page area that is not a Retry: the phone shows no state-changing action. */
function actions(): Element[] {
  return [...screen.getByTestId("phone-page").querySelectorAll("button, input, select, textarea, [role=button], [role=switch], [role=checkbox]")].filter(
    (el) => el.getAttribute("data-phone-action") !== "retry",
  );
}

describe("the phone Overview", () => {
  it("shows where the app runs, what's in it, what needs attention and recent activity, with links only", async () => {
    signInAs("owner");
    mockApi();
    renderPage();
    const preview = await screen.findByTestId("phone-overview-env-preview");
    expect(preview.getAttribute("data-revision")).toBe("2");
    await waitFor(() => expect(preview.textContent).toContain("Failing"));
    expect(screen.getByTestId("phone-overview-not-live").textContent).toBe("1 change is not live yet. Deploy it from a computer.");
    expect(screen.getByTestId("phone-overview-bricks").textContent).toContain("Ledger & Credit WalletNeeds setup");
    expect(screen.getByTestId("phone-overview-workflow-wf-billing").getAttribute("href")).toBe("/p/acme/workflows/wf-billing");
    const need = screen.getByTestId("phone-overview-need-MISSING_CAPABILITY_PROVIDER");
    expect(
      within(need)
        .getByRole("link", { name: /Open on desktop/ })
        .getAttribute("href"),
    ).toBe("/p/acme/bricks/credit-wallet");
    expect(within(need).queryByRole("button", { name: /Fix/ })).toBeNull();
    await waitFor(() => expect(screen.getByTestId("phone-overview-failing-wf-billing").textContent).toContain("Invoice billing failed 2 times"));
    const row = await screen.findByTestId("phone-overview-activity-rev:3");
    expect(within(row).getByRole("link").getAttribute("href")).toBe("/p/acme/history/3");
    expect(actions()).toEqual([]);
    expect(screen.queryByText(/Try your app|Deploy \d|Start empty/)).toBeNull();
  });

  it("says what to do on a computer for an empty project", async () => {
    signInAs("owner", { ...blueprint, bricks: [], entities: [], workflows: [] } as unknown as BlueprintState);
    mockApi();
    renderPage();
    expect((await screen.findByTestId("phone-overview")).getAttribute("data-state")).toBe("empty");
    expect(screen.getByRole("heading", { name: "Your app has nothing in it yet." })).toBeDefined();
    expect(screen.getByTestId("phone-open-on-desktop").textContent).toContain("Building it is done on a computer");
    expect(actions()).toEqual([]);
  });

  it("shows a loading state until the project loads", async () => {
    signInAs("owner", null);
    mockApi();
    renderPage();
    expect((await screen.findByTestId("phone-overview")).getAttribute("data-state")).toBe("loading");
  });

  it("keeps the rest of the page when the environments fail, and Retry reads them again", async () => {
    signInAs("owner");
    const fetch = mockApi({ environmentsFails: true });
    renderPage();
    const status = await screen.findByTestId("phone-overview-status");
    const retry = await within(status).findByRole("button", { name: /Try again/ });
    expect(retry.getAttribute("data-phone-action")).toBe("retry");
    expect(status.textContent).toContain("Studio couldn't check where your app runs.");
    expect(screen.getByTestId("phone-overview-contents")).toBeDefined();
    await screen.findByTestId("phone-overview-activity-rev:3");
    const before = fetch.mock.calls.filter(([u]) => String(u).includes("/environments")).length;
    fireEvent.click(retry);
    await waitFor(() => expect(fetch.mock.calls.filter(([u]) => String(u).includes("/environments")).length).toBe(before + 1));
  });

  it("says the health is unknown when the health read fails (partial)", async () => {
    signInAs("owner");
    mockApi({ healthFails: true });
    renderPage();
    const preview = await screen.findByTestId("phone-overview-env-preview");
    await waitFor(() => expect(preview.textContent).toContain("Health unknown"));
    expect(preview.textContent).toContain("Revision 2");
  });

  it("shows the activity error with Retry while the other sections stay", async () => {
    signInAs("owner");
    mockApi({ timelineFails: true });
    renderPage();
    const activity = await screen.findByTestId("phone-overview-activity");
    await waitFor(() => expect(activity.textContent).toContain("Studio couldn't load recent activity."));
    expect(
      within(activity)
        .getByRole("button", { name: /Try again/ })
        .getAttribute("data-phone-action"),
    ).toBe("retry");
    await screen.findByTestId("phone-overview-env-preview");
  });

  it("shows a viewer the same read-only page", async () => {
    signInAs("viewer");
    mockApi();
    renderPage();
    await screen.findByTestId("phone-overview-env-preview");
    expect(screen.getByTestId("phone-overview-need-MISSING_CAPABILITY_PROVIDER")).toBeDefined();
    await screen.findByTestId("phone-overview-activity-rev:3");
    expect(actions()).toEqual([]);
  });
});
