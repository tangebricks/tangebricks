// Story 10.1: what a brick card shows, from the catalog, the project's bricks and the validation issues.
import { describe, expect, it } from "vitest";
import { brickState, cardMaturity, groupByCategory, tabCategories, visibleApps, visibleBricks } from "../src/pages/bricks/brick-face.ts";
import { DEFAULT_CATALOG, DEFAULT_INTEGRATIONS } from "../src/types.ts";
import type { StudioValidationIssue } from "../src/types.ts";

const manifests = Object.values(DEFAULT_CATALOG);
const filters = { tab: "catalog" as const, query: "", category: "", experimental: false };

describe("brick face (story 10.1)", () => {
  it("states: Off when not in the app, Needs setup with an issue, else On", () => {
    const on = new Set(["credit-wallet", "core-auth"]);
    const issue = { id: "x", brickId: "core-auth" } as StudioValidationIssue;
    expect(brickState("subscription-plans", on, [issue])).toBe("off");
    expect(brickState("core-auth", on, [issue])).toBe("needs-setup");
    expect(brickState("credit-wallet", on, [issue])).toBe("on");
  });

  it("maturity: none for production (the version shows), the tier otherwise, Unverified for a production claim with no evidence", () => {
    expect(cardMaturity({ ui: { derivedTier: "production" } })).toBeNull();
    expect(cardMaturity({ ui: { derivedTier: "beta" } })).toBe("beta");
    expect(cardMaturity({ ui: { maturity: "production" } })).toBe("unverified");
    expect(cardMaturity({ ui: { maturity: "experimental" } })).toBe("experimental");
  });

  it("Catalog hides experimental bricks unless asked, but never one the app has; In your app lists only the app's", () => {
    const experimental = manifests.find((m) => (m.ui?.derivedTier ?? m.ui?.maturity) === "experimental")!;
    expect(visibleBricks(manifests, new Set(), filters).some((m) => m.id === experimental.id)).toBe(false);
    expect(visibleBricks(manifests, new Set(), { ...filters, experimental: true }).some((m) => m.id === experimental.id)).toBe(true);
    expect(visibleBricks(manifests, new Set([experimental.id]), filters).some((m) => m.id === experimental.id)).toBe(true);
    expect(visibleBricks(manifests, new Set(["credit-wallet"]), { ...filters, tab: "app" }).map((m) => m.id)).toEqual(["credit-wallet"]);
    expect(visibleBricks(manifests, new Set(), { ...filters, tab: "imported" })).toEqual([]);
  });

  it("filters by category and search, and groups in the page's category order", () => {
    const billing = visibleBricks(manifests, new Set(), { ...filters, category: "billing" });
    expect(billing.length).toBeGreaterThan(0);
    expect(billing.every((m) => m.ui?.category === "billing")).toBe(true);
    const groups = groupByCategory(visibleBricks(manifests, new Set(), filters)).map((g) => g.category);
    expect(groups.indexOf("identity")).toBeLessThan(groups.indexOf("billing"));
    expect(visibleBricks(manifests, new Set(), { ...filters, query: "subscription" }).map((m) => m.id)).toContain("subscription-plans");
  });

  it("Apps: only on Catalog, under All or Apps; chips list the tab's categories plus Apps", () => {
    const apps = Object.values(DEFAULT_INTEGRATIONS).map((e) => e.manifest);
    expect(visibleApps(apps, filters).length).toBe(apps.length);
    expect(visibleApps(apps, { ...filters, category: "billing" })).toEqual([]);
    expect(visibleApps(apps, { ...filters, tab: "app" })).toEqual([]);
    const chips = tabCategories(manifests, new Set(), filters, true);
    expect(chips.at(-1)).toBe("apps");
    expect(tabCategories(manifests, new Set(["credit-wallet"]), { ...filters, tab: "app" }, true)).toEqual(["billing"]);
  });
});
