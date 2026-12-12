import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioApp } from "../src/App.tsx";
import type { UpgradeReviewPayload } from "../src/api.ts";
import { UpgradeReview } from "../src/components/UpgradeReview.tsx";
import { DeployPlanSheet } from "../src/pages/deploys/plan-sheet.tsx";
import { useStudioStore } from "../src/store.ts";
import { PRESET_BLUEPRINTS } from "../src/types.ts";
import { openUpgradeReviewFromMenu } from "./top-bar-helpers.ts";

// Story 6.3: the upgrade review: per moving brick, its version change (and a major's acknowledgement), its release
// notes (plain text, never markup), the migrations it adds (a destructive one flagged) and the settings that change.

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const NOTES = '<script>window.__pwned = true</script><img src=x onerror="window.__pwned = true"> fixes a rounding error';

const REVIEW: UpgradeReviewPayload = {
  bricks: [
    {
      id: "audit-trail",
      from: "1.3.0",
      to: "1.3.1",
      kind: "patch",
      acknowledgement: null,
      changelog: [{ version: "1.3.1", notes: NOTES }],
      migrations: [],
      settings: [],
      settingErrors: [],
    },
    {
      id: "credit-wallet",
      from: "2.0.0",
      to: "2.1.0",
      kind: "minor",
      acknowledgement: null,
      changelog: [{ version: "2.1.0", notes: null }],
      migrations: [{ name: "0007_credit-wallet__0005_review.sql" }, { name: "0008_credit-wallet__0006_drop.sql", destructive: 'Drops table "cw_old"' }],
      settings: [
        { setting: "reviewContact", change: "added", to: "", needsValue: true },
        { setting: "reviewLimit", change: "default-changed", from: 3, to: 5 },
      ],
      settingErrors: [],
    },
    {
      id: "core-auth",
      from: "2.2.0",
      to: "3.0.0",
      kind: "major",
      acknowledgement: { key: "core-auth@3", acknowledged: false },
      changelog: [{ version: "3.0.0", notes: "sessions are shorter" }],
      migrations: null,
      settings: [],
      settingErrors: [],
    },
  ],
};

/** Story 11.4: the deploy plan sheet (the review moved there from the legacy full plan and the review dialog). */
function planSheet(envName: "preview" | "production", props: { section?: "upgrades" } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={client} key={envName}>
      <DeployPlanSheet open project="acme-saas" orgId="org_acme" envName={envName} onClose={() => {}} onFix={() => {}} {...props} />
    </QueryClientProvider>
  );
}

const planFor = (envName: string) => ({
  project: "acme-saas",
  envName,
  revision: 8,
  action: "update",
  worker: { scriptName: `px-acme-saas-${envName}`, currentBuildHash: "a".repeat(64), nextBuildHash: "b".repeat(64), changed: true },
  d1: { databaseName: `px-acme-saas-${envName}-db`, createDatabase: false, pendingMigrations: [], pendingMigrationSql: {}, destructiveWarnings: [] },
  queues: [],
  cronTriggers: { currentCrons: [], nextCrons: [], schedulesCount: 0, changed: false },
  workflows: [],
  secrets: [],
  blockers: [],
});

const upgrades = {
  project: "acme-saas",
  envName: "preview",
  catalogVersion: "f".repeat(64),
  deployed: { buildHash: "a".repeat(64), revision: 3 },
  upgradeAvailable: true,
  highest: "major",
  bricks: REVIEW.bricks.map((b) => ({ id: b.id, from: b.from, to: b.to, kind: b.kind })),
  requiresAcknowledgement: ["core-auth@3"],
  review: REVIEW,
};

describe("the upgrade review (story 6.3)", () => {
  beforeEach(() => {
    useStudioStore.getState().resetStore({
      user: { id: "usr_owner", email: "owner@example.com", name: "Owner" },
      orgs: [{ id: "org_acme", slug: "acme", name: "Acme Labs", role: "owner" }],
      activeOrgId: "org_acme",
      activeProjectId: "acme-saas",
      currentRevision: 7,
      projectState: { ...PRESET_BLUEPRINTS["b2b-workspace-app"]!, project: "acme-saas" },
    });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (window as unknown as { __pwned?: boolean }).__pwned;
  });

  it("shows the four parts per brick, and release notes as literal text", () => {
    render(<UpgradeReview review={REVIEW} acknowledged={[]} testIdPrefix="t" />);
    expect(screen.getByTestId("t-upgrade-review-version-audit-trail").textContent).toBe("audit-trail: 1.3.0 → 1.3.1 (patch)");
    const notes = screen.getByTestId("t-upgrade-review-notes-audit-trail-1.3.1");
    expect(notes.textContent).toContain(NOTES);
    expect(notes.querySelector("script, img")).toBeNull();
    expect((window as unknown as { __pwned?: boolean }).__pwned).toBeUndefined();
    expect(screen.getByTestId("t-upgrade-review-migrations-audit-trail").textContent).toContain("No new migrations");
    expect(screen.getByTestId("t-upgrade-review-settings-audit-trail").textContent).toContain("No settings change");

    expect(screen.getByTestId("t-upgrade-review-notes-credit-wallet-2.1.0").textContent).toBe("No notes for 2.1.0");
    expect(screen.getByTestId("t-upgrade-review-migration-0007_credit-wallet__0005_review.sql").getAttribute("data-destructive")).toBe("false");
    const drop = screen.getByTestId("t-upgrade-review-migration-0008_credit-wallet__0006_drop.sql");
    expect(drop.getAttribute("data-destructive")).toBe("true");
    expect(drop.textContent).toContain("blocked until you confirm it");
    expect(screen.getByTestId("t-upgrade-review-setting-credit-wallet-reviewContact").textContent).toContain("needs a value");
    expect(screen.getByTestId("t-upgrade-review-setting-credit-wallet-reviewLimit").textContent).toContain("default changes from 3 to 5");

    expect(screen.getByTestId("t-upgrade-review-ack-core-auth").textContent).toBe("Needs acknowledgement (core-auth@3)");
    expect(screen.getByTestId("t-upgrade-review-migrations-core-auth").textContent).toContain("Not known");
  });

  it("an acknowledgement already sent shows as given", () => {
    render(<UpgradeReview review={REVIEW} acknowledged={["core-auth@3"]} testIdPrefix="t" />);
    expect(screen.getByTestId("t-upgrade-review-ack-core-auth").getAttribute("data-acknowledged")).toBe("true");
  });

  it("the deploy plan offers the review of its environment before deploying", async () => {
    const asked: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      asked.push(url);
      if (/\/environments\/preview\/upgrades/.test(url)) return json(upgrades);
      if (/\/environments\/production\/upgrades/.test(url)) return json({ ...upgrades, upgradeAvailable: false, review: { bricks: [] } });
      const plan = /\/environments\/(preview|production)\/plan$/.exec(url);
      if (plan) return json(planFor(plan[1]!));
      return json({});
    });
    render(planSheet("preview"));
    const toggle = await screen.findByTestId("deploy-plan-review-upgrade-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("deploy-plan-upgrade-review")).toBeNull();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const review = screen.getByTestId("deploy-plan-upgrade-review");
    expect(within(review).getByTestId("deploy-plan-upgrade-review-brick-credit-wallet")).toBeTruthy();
    cleanup();
    // production has nothing to upgrade: no review offered there
    render(planSheet("production"));
    await waitFor(() => expect(asked.some((u) => u.includes("/environments/production/upgrades"))).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId("deploy-plan-review-upgrade-toggle")).toBeNull();
  });

  it("the environment chip's Upgrades line leads, through Deploys' Review, to the deploy plan at its Upgrades, the review shown and focused", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (/\/environments\/[a-z]+\/upgrades/.test(url)) return json(upgrades);
      if (/\/environments\/[a-z]+\/plan$/.test(url)) return json(planFor("preview"));
      if (/\/environments(\?|$)/.test(url))
        return json({
          project: "acme-saas",
          orgId: "org_acme",
          activeToken: {
            tokenRef: "cf_tok_1",
            orgId: "org_acme",
            accountId: "acc_1",
            accountName: "Acme",
            tokenLast4: "9a8b",
            scopes: [],
            status: "active",
            createdAt: "2026-12-01T00:00:00Z",
            lastVerifiedAt: "2026-12-01T00:00:00Z",
          },
          environments: [{ envName: "preview", deployedRev: 3, buildHash: "a".repeat(64) }],
          sandbox: null,
        });
      return json({});
    });
    render(<StudioApp />);
    await openUpgradeReviewFromMenu();
    const sheet = await screen.findByTestId("deploy-plan-sheet");
    expect(sheet.getAttribute("data-env")).toBe("preview");
    const review = await screen.findByTestId("deploy-plan-upgrade-review");
    expect(within(review).getByTestId("deploy-plan-upgrade-review-brick-core-auth")).toBeTruthy();
    expect(screen.getByTestId("deploy-plan-review-upgrade-toggle").getAttribute("aria-expanded")).toBe("true");
    await waitFor(() => expect(review.contains(document.activeElement)).toBe(true));
    expect(screen.queryByTestId("upgrade-review-dialog")).toBeNull();
  });

  it("Review opens the environment it reviews, and Escape returns focus to that Review", async () => {
    const production = { ...upgrades, envName: "production" };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (/\/environments\/[a-z]+\/upgrades/.test(url)) return json(production);
      if (/\/environments\/[a-z]+\/plan$/.test(url)) return json(planFor("production"));
      if (/\/environments(\?|$)/.test(url))
        return json({
          project: "acme-saas",
          orgId: "org_acme",
          activeToken: {
            tokenRef: "cf_tok_1",
            orgId: "org_acme",
            accountId: "acc_1",
            accountName: "Acme",
            tokenLast4: "9a8b",
            scopes: [],
            status: "active",
            createdAt: "2026-12-01T00:00:00Z",
            lastVerifiedAt: "2026-12-01T00:00:00Z",
          },
          environments: [{ envName: "production", deployedRev: 3, buildHash: "a".repeat(64) }],
          sandbox: null,
        });
      return json({});
    });
    render(<StudioApp />);
    await openUpgradeReviewFromMenu("production");
    const opener = screen.getByTestId("deploys-upgrades-review-production");
    const sheet = await screen.findByTestId("deploy-plan-sheet");
    expect(sheet.getAttribute("data-env")).toBe("production");
    const review = await screen.findByTestId("deploy-plan-upgrade-review");
    await waitFor(() => expect(review.contains(document.activeElement)).toBe(true));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("deploy-plan-sheet")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it("once the plan has loaded, the review is the plan's own (the build it deploys); before, the next new revision's", async () => {
    const planReview: UpgradeReviewPayload = { bricks: [{ ...REVIEW.bricks[0]!, id: "plan-only-brick" }] };
    let releasePlan: () => void = () => {};
    const planHeld = new Promise<void>((resolve) => (releasePlan = resolve));
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (/\/environments\/preview\/upgrades/.test(url)) return json(upgrades);
      if (/\/environments\/preview\/plan/.test(url)) {
        await planHeld;
        return json({
          project: "acme-saas",
          envName: "preview",
          revision: 8,
          action: "update",
          worker: { scriptName: "px-acme-saas-preview", currentBuildHash: "a".repeat(64), nextBuildHash: "b".repeat(64), changed: true },
          d1: { databaseName: "px-acme-saas-preview-db", createDatabase: false, pendingMigrations: [], pendingMigrationSql: {}, destructiveWarnings: [] },
          queues: [],
          cronTriggers: { currentCrons: [], nextCrons: [], schedulesCount: 0, changed: false },
          workflows: [],
          secrets: [],
          blockers: [],
          upgrades: { upgradeAvailable: true, highest: "patch", review: planReview },
        });
      }
      return json({});
    });
    render(planSheet("preview", { section: "upgrades" }));
    const source = await screen.findByTestId("deploy-plan-upgrade-review-source");
    expect(source.getAttribute("data-source")).toBe("next-revision");
    expect(screen.getByTestId("deploy-plan-upgrade-review-brick-credit-wallet")).toBeTruthy();
    releasePlan();
    await waitFor(() => expect(screen.getByTestId("deploy-plan-upgrade-review-source").getAttribute("data-source")).toBe("plan"));
    expect(screen.getByTestId("deploy-plan-upgrade-review-brick-plan-only-brick")).toBeTruthy();
    expect(screen.queryByTestId("deploy-plan-upgrade-review-brick-credit-wallet")).toBeNull();
    // the toggle stayed mounted throughout
    expect(screen.getByTestId("deploy-plan-review-upgrade-toggle").getAttribute("aria-expanded")).toBe("true");
  });
});
