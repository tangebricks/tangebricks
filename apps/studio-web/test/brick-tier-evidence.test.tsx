import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BricksPage } from "../src/pages/bricks/index.tsx";
import { useStudioStore } from "../src/store.ts";
import { DEFAULT_CATALOG, DEFAULT_INTEGRATIONS, type BlueprintState, type CatalogBrickManifest, type CatalogIntegrationManifest } from "../src/types.ts";

// Story 10.4: the page sits in an InspectorLayout (react-resizable-panels), which observes sizes; jsdom has none.
class NoopResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (typeof globalThis.ResizeObserver === "undefined") vi.stubGlobal("ResizeObserver", NoopResizeObserver);

const sampleBlueprint: BlueprintState = {
  schemaVersion: 2,
  project: "tier-evidence-demo",
  identity: "core-auth",
  bricks: [
    { id: "test-beta-brick", config: {} },
    { id: "test-unverified-brick", config: {} },
  ],
  entities: [],
  workflows: [],
  secretRefs: [],
};

const customCatalog: Record<string, CatalogBrickManifest> = {
  ...DEFAULT_CATALOG,
  "test-beta-brick": {
    manifestVersion: 2,
    kind: "brick",
    id: "test-beta-brick",
    version: "1.0.0",
    provides: ["test-beta"],
    requires: [],
    migrations: [],
    routePrefixes: ["test-beta"],
    npmDependencies: {},
    settings: {},
    ui: {
      displayName: "Test Beta Brick",
      category: "developer",
      summary: "A brick in beta with tier evidence",
      maturity: "beta",
      derivedTier: "beta",
      blockers: ["ASSERTIONS_BELOW_MIN"],
      evidence: {
        gitSha: "abc1234567890abcdef1234567890abcdef12",
        runAt: "2026-11-08T10:00:00.000Z",
        assertionCount: 15,
      },
    },
    worker: { package: "@tangebricks/test-beta", routes: [] },
  },
  "test-unverified-brick": {
    manifestVersion: 2,
    kind: "brick",
    id: "test-unverified-brick",
    version: "1.0.0",
    provides: ["test-unverified"],
    requires: [],
    migrations: [],
    routePrefixes: ["test-unverified"],
    npmDependencies: {},
    settings: {},
    ui: {
      displayName: "Test Unverified Brick",
      category: "developer",
      summary: "A brick with no tier evidence",
    },
    worker: { package: "@tangebricks/test-unverified", routes: [] },
  },
};

const customIntegrations: Record<string, { manifest: CatalogIntegrationManifest; nodes?: any[] }> = {
  ...DEFAULT_INTEGRATIONS,
  "stripe-live": {
    manifest: {
      manifestVersion: 2,
      kind: "integration",
      app: "stripe-live",
      version: "1.0.0",
      ui: {
        displayName: "Stripe Live",
        category: "billing",
        summary: "Live stripe integration",
        maturity: "beta",
        derivedTier: "beta",
        blockers: ["LIVE_CANARY_STALE"],
        evidence: {
          gitSha: "def5678901234567890abcdef1234567890ab",
          runAt: "2026-11-08T10:00:00.000Z",
          assertionCount: 42,
          liveVerifiedAt: "2026-11-08T09:00:00.000Z",
        },
      },
      auth: { type: "apiKey" },
      baseUrl: "https://api.stripe.com",
      operations: [],
    },
  },
  "discord-stale": {
    manifest: {
      manifestVersion: 2,
      kind: "integration",
      app: "discord-stale",
      version: "1.0.0",
      ui: {
        displayName: "Discord Stale",
        category: "communication",
        summary: "Discord integration never live checked",
        maturity: "beta",
        derivedTier: "beta",
        blockers: ["LIVE_CANARY_STALE"],
        evidence: {
          gitSha: "111222333444555666777888999000aaabbbccc",
          runAt: "2026-11-08T10:00:00.000Z",
          assertionCount: 20,
          liveVerifiedAt: null,
        },
      },
      auth: { type: "none" },
      baseUrl: "https://discord.com",
      operations: [],
    },
  },
  "unverified-integration": {
    manifest: {
      manifestVersion: 2,
      kind: "integration",
      app: "unverified-integration",
      version: "1.0.0",
      ui: {
        displayName: "Unverified Integration",
        category: "communication",
        summary: "Integration with no evidence",
        maturity: "production",
      },
      auth: { type: "none" },
      baseUrl: "https://example.com",
      operations: [],
    },
  },
};

describe("UC5.7: Studio shows tier evidence (derived tier, last run SHA/date, live check)", () => {
  beforeEach(() => {
    useStudioStore.getState().resetStore();
  });

  afterEach(() => {
    cleanup();
  });

  it("Task 1 & AC1, AC2: the Bricks page's cards show the derived tier, and Unverified (never Production) for a row without evidence", () => {
    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "builder@example.com", name: "Builder" },
      orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
      activeOrgId: "org_1",
      projectState: sampleBlueprint,
      catalog: customCatalog,
      activeNav: "bricks",
    });
    (useStudioStore as any).setState({ integrations: customIntegrations });

    render(<BricksPage />);

    // 1. A brick with derivedTier "beta" shows Beta. Its evidence details moved to the inspector (story 10.1).
    expect(screen.getByTestId("enabled-brick-maturity-test-beta-brick").textContent).toBe("Beta");

    // 2. A brick without evidence shows Unverified, not Production (AC1, AC2)
    const unverifiedBrickBadge = screen.getByTestId("enabled-brick-maturity-test-unverified-brick");
    expect(unverifiedBrickBadge.textContent).toContain("Unverified");
    expect(unverifiedBrickBadge.textContent).not.toContain("Production");

    // 3. The curated integrations sit under Apps in Catalog, read-only, with their tier.
    act(() => useStudioStore.getState().setView({ bricksTab: "catalog" }));
    expect(screen.getByTestId("integration-maturity-stripe-live").textContent).toContain("Beta");
    expect(screen.getByTestId("integration-maturity-discord-stale").textContent).toContain("Beta");
    const unverifiedIntBadge = screen.getByTestId("integration-maturity-unverified-integration");
    expect(unverifiedIntBadge.textContent).toContain("Unverified");
    expect(unverifiedIntBadge.textContent).not.toContain("Production");
    expect(screen.getByTestId("integration-card-stripe-live").textContent).not.toContain("Turn on");
  });
});
