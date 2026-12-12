// Story 12.10: the desktop Workflows page loads in its own chunk (so the phone never loads React Flow). test/setup.ts
// renders the page directly for every other test; this file runs the real lazy wrapper: the page's loading state
// while the chunk loads, then the page, and an error with a Reload action when the chunk fails to load (a deploy
// replaced it while the tab stayed open, or the connection dropped).
import { RouterProvider, createMemoryHistory, createRootRoute, createRouter } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WORKFLOWS_COPY } from "../src/copy/workflows.ts";
import { useStudioStore } from "../src/store.ts";
import type { BlueprintState } from "../src/types.ts";

type LazyPageModule = typeof import("../src/pages/workflows/lazy-page.tsx");
const LAZY_PAGE = "../src/pages/workflows/lazy-page.tsx";

const noWorkflows: BlueprintState = {
  schemaVersion: 2,
  project: "acme-saas",
  identity: "core-auth",
  bricks: [{ id: "core-auth", config: {} }],
  entities: [],
  workflows: [],
  secretRefs: [],
};

describe("the lazy Workflows page (story 12.10)", () => {
  beforeEach(() => {
    useStudioStore.getState().resetStore({ projectState: noWorkflows, activeNav: "workflows" });
  });

  afterEach(() => {
    cleanup();
    vi.doUnmock("../src/pages/workflows/index.tsx");
    vi.restoreAllMocks();
  });

  it("shows the page's loading state while the chunk loads, then the page", async () => {
    const { LazyWorkflowsPage } = await vi.importActual<LazyPageModule>(LAZY_PAGE);
    render(<LazyWorkflowsPage workflowId={null} />);

    expect(screen.getByTestId("workflows-page").getAttribute("data-state")).toBe("loading");
    expect(screen.getByLabelText(WORKFLOWS_COPY.loading)).toBeDefined();

    // The real page: the project has no workflows, so its empty state.
    expect(await screen.findByText(WORKFLOWS_COPY.emptyTitle, undefined, { timeout: 15_000 })).toBeDefined();
    expect(screen.getByTestId("workflows-page").getAttribute("data-state")).toBe("empty");
  });

  it("shows an error with Reload when the chunk fails to load, and Reload reloads the tab (the router's go(0))", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    // A fresh module graph, so the lazy import asks for the page module again, and that load fails.
    vi.resetModules();
    vi.doMock("../src/pages/workflows/index.tsx", () => {
      throw new Error("Failed to fetch dynamically imported module");
    });
    const { LazyWorkflowsPage } = await vi.importActual<LazyPageModule>(LAZY_PAGE);
    const history = createMemoryHistory({ initialEntries: ["/"] });
    const reload = vi.spyOn(history, "go").mockImplementation(() => {});
    const router = createRouter({ routeTree: createRootRoute({ component: () => <LazyWorkflowsPage workflowId={null} /> }), history });
    render(<RouterProvider router={router} />);

    expect(await screen.findByText(WORKFLOWS_COPY.chunkFailed)).toBeDefined();
    expect(screen.getByTestId("workflows-page").getAttribute("data-state")).toBe("error");
    fireEvent.click(screen.getByRole("button", { name: WORKFLOWS_COPY.chunkReload }));
    expect(reload).toHaveBeenCalledWith(0);
  });
});
