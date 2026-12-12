// Story 10.1: the Bricks page on the new shell. The tabs, search, category chips and "Include experimental" live in the
// URL (the bricks search schema, mirrored into the store's view); cards are grouped by category with their state words;
// selecting a card puts the brick in the path; turning a brick on still opens the legacy modal; a viewer sees the lock
// and the reason with no turn-on or turn-off action; and the page's loading, empty, no-match and partial states.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BRICKS_COPY } from "../src/copy/bricks.ts";
import { DEFAULT_VIEW, bricksSearchSchema, hrefForState, viewFromSearch } from "../src/navigation.ts";
import type { StudioNavigationState } from "../src/navigation.ts";
import { BricksPage } from "../src/pages/bricks/index.tsx";
import { useStudioStore } from "../src/store.ts";
import { readinessCopy, subjectOfIssue } from "../src/copy/readiness.ts";
import { DEFAULT_CATALOG, computeStudioValidationIssues } from "../src/types.ts";
import type { BlueprintState } from "../src/types.ts";

// Story 10.4: the page sits in an InspectorLayout (react-resizable-panels), which observes sizes; jsdom has none.
class NoopResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (typeof globalThis.ResizeObserver === "undefined") vi.stubGlobal("ResizeObserver", NoopResizeObserver);

const blueprint = (bricks: string[]): BlueprintState => ({
  schemaVersion: 2,
  project: "acme-saas",
  identity: "stub",
  bricks: bricks.map((id) => ({ id, config: {} })),
  entities: [],
  workflows: [],
  secretRefs: [],
});

function signIn(role: "owner" | "viewer", bricks: string[] | null, view: Partial<typeof DEFAULT_VIEW> = {}) {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
    activeProjectId: "acme-saas",
    projectState: bricks ? blueprint(bricks) : null,
    catalog: DEFAULT_CATALOG,
    activeNav: "bricks",
    view: { ...DEFAULT_VIEW, ...view },
  });
}

afterEach(() => cleanup());

describe("the bricks search schema and the URL (story 10.1)", () => {
  it("keeps a valid tab, query, category and experimental flag, and drops defaults and unknown values", () => {
    expect(bricksSearchSchema.parse({ tab: "catalog", q: "wallet", category: "billing", experimental: "1" })).toEqual({
      tab: "catalog",
      q: "wallet",
      category: "billing",
      experimental: "1",
    });
    const dropped = bricksSearchSchema.parse({ tab: "app", category: "nope", experimental: "yes", q: "", stray: "x" });
    expect(Object.values(dropped).filter((v) => v !== undefined)).toEqual([]);
  });

  it("mirrors the search into the view, and writes the view back after the selected brick's path", () => {
    const view = viewFromSearch("bricks", { tab: "catalog", q: "pay", category: "billing", experimental: "1" }, DEFAULT_VIEW);
    expect(view).toMatchObject({ bricksTab: "catalog", bricksQuery: "pay", bricksCategory: "billing", bricksExperimental: true });
    const state: StudioNavigationState = {
      activeOrgId: "org_1",
      orgs: [],
      activeProjectId: "acme-saas",
      activeNav: "bricks",
      selection: { kind: "brick", id: "credit-wallet" },
      activeWorkflowId: null,
      runHistoryDrawerOpen: false,
      activeProposalId: null,
      requestedProposalId: null,
      view,
    };
    expect(hrefForState(state)).toBe("/p/acme-saas/bricks/credit-wallet?tab=catalog&q=pay&category=billing&experimental=1");
    expect(hrefForState({ ...state, selection: null, view: DEFAULT_VIEW })).toBe("/p/acme-saas/bricks");
    // The environment rides after the view; Imported APIs carries no category, and only Catalog carries experimental.
    expect(hrefForState({ ...state, view: { ...view, environment: "production" } })).toBe(
      "/p/acme-saas/bricks/credit-wallet?tab=catalog&q=pay&category=billing&experimental=1&env=production",
    );
    expect(hrefForState({ ...state, selection: null, view: { ...view, bricksTab: "imported", environment: "production" } })).toBe(
      "/p/acme-saas/bricks?tab=imported&q=pay&env=production",
    );
    expect(hrefForState({ ...state, selection: null, view: { ...view, bricksTab: "app" } })).toBe("/p/acme-saas/bricks?q=pay&category=billing");
    expect(viewFromSearch("bricks", { tab: "imported", category: "billing", experimental: "1" }, DEFAULT_VIEW)).toMatchObject({
      bricksCategory: "",
      bricksExperimental: false,
    });
    // Another page's search does not touch the bricks view.
    expect(viewFromSearch("data", { tab: "browser" }, view)).toMatchObject({ bricksTab: "catalog", bricksCategory: "billing" });
  });
});

describe("Bricks page (story 10.1)", () => {
  it("shows a skeleton while the project loads", () => {
    signIn("owner", null);
    render(<BricksPage />);
    expect(screen.getByTestId("view-bricks").getAttribute("data-state")).toBe("loading");
  });

  it("groups In your app's bricks by category with their state words, and counts each tab", () => {
    signIn("owner", ["credit-wallet", "multi-workspace", "core-auth"]);
    render(<BricksPage />);
    const page = screen.getByTestId("view-bricks");
    expect(page.getAttribute("data-tab")).toBe("app");
    expect(within(screen.getByTestId("bricks-group-billing")).getByTestId("enabled-brick-card-credit-wallet")).toBeTruthy();
    expect(screen.getByRole("heading", { name: /Money/ })).toBeTruthy();
    const card = screen.getByTestId("enabled-brick-card-core-auth");
    expect(["on", "needs-setup"]).toContain(card.getAttribute("data-state"));
    expect(screen.getByRole("tab", { name: /In your app/ }).textContent).toContain("3");
    // The card's action is Turn off for a brick that is on.
    expect(screen.getByTestId("enabled-brick-disable-credit-wallet").textContent).toBe(BRICKS_COPY.turnOff);
  });

  it("Catalog with a category chip lists only that category, with On and Off cards; Apps lists the integrations read-only", () => {
    signIn("owner", ["credit-wallet"], { bricksTab: "catalog", bricksCategory: "billing" });
    render(<BricksPage />);
    expect(screen.getByTestId("bricks-category-billing").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("catalog-brick-card-credit-wallet").getAttribute("data-state")).not.toBe("off");
    expect(screen.getByTestId("catalog-brick-card-subscription-plans").getAttribute("data-state")).toBe("off");
    expect(screen.queryByTestId("catalog-brick-card-core-auth")).toBeNull();
    expect(screen.queryByTestId("bricks-group-apps")).toBeNull();

    fireEvent.click(screen.getByTestId("bricks-category-apps"));
    expect(useStudioStore.getState().view.bricksCategory).toBe("apps");
    const apps = screen.getByTestId("bricks-group-apps");
    expect(within(apps).getAllByText(BRICKS_COPY.openConnections).length).toBeGreaterThan(0);
    expect(within(apps).queryByText(BRICKS_COPY.turnOn)).toBeNull();
    // Pressing the pressed chip again goes back to All.
    fireEvent.click(screen.getByTestId("bricks-category-apps"));
    expect(useStudioStore.getState().view.bricksCategory).toBe("");
  });

  it("selecting a card selects the brick (lit), and Turn on opens the turn-on sheet", () => {
    signIn("owner", [], { bricksTab: "catalog" });
    render(<BricksPage />);
    fireEvent.click(screen.getByTestId("catalog-brick-card-credit-wallet"));
    expect(useStudioStore.getState().selection).toEqual({ kind: "brick", id: "credit-wallet" });
    expect(screen.getByTestId("catalog-brick-card-credit-wallet").getAttribute("data-selected")).toBe("true");

    fireEvent.click(screen.getByTestId("catalog-brick-enable-credit-wallet"));
    expect(screen.getByTestId("brick-enable-sheet")).toBeTruthy();
    expect(screen.getByTestId("brick-enable-requires").textContent).toContain("Multi-Tenant Hierarchy");
    fireEvent.click(screen.getByTestId("brick-enable-cancel"));
    expect(screen.queryByTestId("brick-enable-sheet")).toBeNull();
  });

  it("a viewer sees the lock and the reason, no Turn on or Turn off, and no Import, only its reason", () => {
    signIn("viewer", ["credit-wallet"], { bricksTab: "catalog" });
    render(<BricksPage />);
    expect(screen.getByTestId("bricks-read-only").textContent).toContain("Viewers can't change this project.");
    expect(screen.queryByTestId("catalog-brick-enable-subscription-plans")).toBeNull();
    expect(screen.queryByTestId("catalog-brick-disable-credit-wallet")).toBeNull();
    // Story 10.6: no Import for a viewer, only why.
    expect(screen.queryByTestId("import-api-open")).toBeNull();
    expect(screen.getByTestId("import-api-reason").textContent).toContain("Viewers can't import APIs.");
    // Cards still open the brick for reading.
    fireEvent.click(screen.getByTestId("catalog-brick-card-credit-wallet"));
    expect(useStudioStore.getState().selection).toEqual({ kind: "brick", id: "credit-wallet" });
  });

  it("teaches when the app has no bricks, and Browse the catalog switches the tab", () => {
    signIn("owner", []);
    render(<BricksPage />);
    const empty = screen.getByTestId("bricks-app-empty");
    expect(empty.textContent).toContain(BRICKS_COPY.appEmptyTitle);
    fireEvent.click(within(empty).getByText(BRICKS_COPY.appEmptyAction));
    expect(useStudioStore.getState().view.bricksTab).toBe("catalog");
  });

  it("says when nothing matches, and Clear filters brings every brick back", () => {
    signIn("owner", [], { bricksTab: "catalog", bricksQuery: "zzzz-no-such-brick" });
    render(<BricksPage />);
    fireEvent.click(within(screen.getByTestId("bricks-no-match")).getByText(BRICKS_COPY.noMatchAction));
    expect(useStudioStore.getState().view).toMatchObject({ bricksQuery: "", bricksCategory: "", bricksExperimental: false });
    expect(screen.getByTestId("catalog-brick-card-credit-wallet")).toBeTruthy();
  });

  it("shows the rest and a callout when a brick in the app is missing from the catalog (partial)", () => {
    signIn("owner", ["credit-wallet", "retired-brick"]);
    render(<BricksPage />);
    expect(screen.getByTestId("bricks-partial").textContent).toContain(BRICKS_COPY.partialTitle(1));
    expect(screen.getByTestId("enabled-brick-card-credit-wallet")).toBeTruthy();
  });

  it("Imported APIs teaches with Import an API when the project has none", () => {
    signIn("owner", [], { bricksTab: "imported" });
    render(<BricksPage />);
    expect(screen.getByTestId("bricks-imported-empty").textContent).toContain(BRICKS_COPY.importedEmptyTitle);
    expect(screen.queryByTestId("bricks-category-all")).toBeNull();
  });

  it("a search typed in the box goes into the view (and so the URL) and narrows the cards", () => {
    signIn("owner", [], { bricksTab: "catalog" });
    render(<BricksPage />);
    act(() => {
      fireEvent.change(screen.getByTestId("bricks-search-input"), { target: { value: "subscription" } });
    });
    expect(useStudioStore.getState().view.bricksQuery).toBe("subscription");
    expect(screen.getByTestId("catalog-brick-card-subscription-plans")).toBeTruthy();
    expect(screen.queryByTestId("catalog-brick-card-credit-wallet")).toBeNull();
  });

  it("Imported APIs says when the search matches none of the project's imports, and Clear filters brings them back", () => {
    signIn("owner", [], { bricksTab: "imported", bricksQuery: "zzzz" });
    useStudioStore.setState((s) => ({
      projectState: {
        ...s.projectState!,
        integrations: {
          petstore: {
            manifest: { app: "petstore", baseUrl: "https://api.petstore.example", operations: [], auth: { type: "none" }, ui: { displayName: "Petstore" } },
            source: { kind: "url", url: "https://specs.example/petstore.json" },
          },
        } as never,
      },
    }));
    render(<BricksPage />);
    expect(screen.queryByTestId("imported-integration-card-petstore")).toBeNull();
    fireEvent.click(within(screen.getByTestId("bricks-no-match")).getByText(BRICKS_COPY.noMatchAction));
    expect(screen.getByTestId("imported-integration-card-petstore")).toBeTruthy();
  });

  it("a card that needs setup says why, in the readiness copy's plain sentence", () => {
    const enabled = ["core-auth", "checkout-gateway", "credit-wallet", "multi-workspace"];
    signIn("owner", enabled);
    const { projectState, catalog, secrets, readiness } = useStudioStore.getState();
    const issue = computeStudioValidationIssues(projectState, catalog, secrets, readiness).find((i) => i.brickId && enabled.includes(i.brickId));
    expect(issue).toBeDefined();
    render(<BricksPage />);
    const card = screen.getByTestId(`enabled-brick-card-${issue!.brickId}`);
    expect(card.getAttribute("data-state")).toBe("needs-setup");
    const sentence = readinessCopy(issue!.code, subjectOfIssue(issue!), { withDetails: false }).sentence;
    expect(card.textContent).toContain(sentence);
    expect(card.textContent).not.toContain(issue!.code);
  });

  it("switching tabs drops a category Imported can't use and experimental outside Catalog", () => {
    signIn("owner", [], { bricksTab: "catalog", bricksCategory: "billing", bricksExperimental: true });
    render(<BricksPage />);
    fireEvent.click(screen.getByRole("tab", { name: /Imported APIs/ }));
    expect(useStudioStore.getState().view).toMatchObject({ bricksTab: "imported", bricksCategory: "", bricksExperimental: false });
  });
});
