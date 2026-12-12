import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { brickMatchesSearch } from "../src/brick-search.ts";
import { DEFAULT_VIEW } from "../src/navigation.ts";
import { BricksPage } from "../src/pages/bricks/index.tsx";
import { useStudioStore } from "../src/store.ts";
import { DEFAULT_CATALOG } from "../src/types.ts";

// Story 10.4: the page sits in an InspectorLayout (react-resizable-panels), which observes sizes; jsdom has none.
class NoopResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (typeof globalThis.ResizeObserver === "undefined") vi.stubGlobal("ResizeObserver", NoopResizeObserver);

// Story 4.8 STUDIO_SEARCH: the brick search also matches the manifest's ui.keywords, as the MCP search_bricks tool does.
describe("Studio brick search matches ui.keywords (story 4.8)", () => {
  beforeEach(() => {
    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "builder@example.com", name: "Builder" },
      orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
      activeOrgId: "org_1",
      projectState: { schemaVersion: 2, project: "search-demo", identity: "stub", bricks: [], entities: [], workflows: [], secretRefs: [] },
      catalog: DEFAULT_CATALOG,
      activeNav: "bricks",
      view: { ...DEFAULT_VIEW, bricksTab: "catalog" },
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('"integrations" lists public-api-keys, and "audit history" lists audit-trail', () => {
    render(<BricksPage />);
    const search = screen.getByTestId("bricks-search-input");

    fireEvent.change(search, { target: { value: "integrations" } });
    expect(screen.queryByTestId("catalog-brick-card-public-api-keys")).not.toBeNull();

    fireEvent.change(search, { target: { value: "audit history" } });
    expect(screen.queryByTestId("catalog-brick-card-audit-trail")).not.toBeNull();
    expect(screen.queryByTestId("catalog-brick-card-public-api-keys")).toBeNull();
  });

  it("matches a keyword by its start, every word on its own, and not in a keyword's middle", () => {
    const keys = DEFAULT_CATALOG["public-api-keys"]!;
    const audit = DEFAULT_CATALOG["audit-trail"]!;
    expect(brickMatchesSearch(keys, "integration")).toBe(true);
    expect(brickMatchesSearch(keys, "api access")).toBe(true);
    expect(brickMatchesSearch(keys, "tokens")).toBe(true);
    expect(brickMatchesSearch(audit, "activity log")).toBe(true);
    expect(brickMatchesSearch(audit, "compliance")).toBe(true);
    expect(brickMatchesSearch(keys, "ntegrations")).toBe(false);
    expect(brickMatchesSearch(keys, "")).toBe(true);
    // A catalog entry without provides or keywords is searched, not a crash.
    const bare = { ...keys, provides: undefined, ui: { ...keys.ui!, keywords: undefined } } as unknown as typeof keys;
    expect(brickMatchesSearch(bare, "integrations")).toBe(false);
    expect(brickMatchesSearch(bare, "public-api-keys")).toBe(true);
  });
});
