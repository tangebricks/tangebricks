// Story 10.5: the brick inspector's About and Upgrades tabs and its footer. The open tab is the URL's `panel` (only with
// a brick open; dropped otherwise and when the project switches). About says what the brick is for, its maturity with
// the reason, its version, and what it provides and requires. Upgrades reads each environment's upgrades through a
// react-query hook (`['p', project, 'upgrades', env]`, the abort signal passed through) and shows the brick's move,
// its class and notes, with a way to the deploy plan and no apply action. The footer's Turn off opens the turn-off sheet;
// a viewer sees only the reason.
import { computeSemanticDiff } from "@tangebricks/blueprint";
import { isRedirect } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioApp } from "../src/App.tsx";
import type { EnvironmentUpgradesPayload } from "../src/api.ts";
import { brickUpgrade, environmentUpgradesKey } from "../src/data/upgrades.ts";
import { DEFAULT_VIEW, bricksSearchSchema, correctBricksSearch, hrefForState, viewFromSearch } from "../src/navigation.ts";
import type { StudioNavigationState } from "../src/navigation.ts";
import { OPEN_DEPLOY_EVENT } from "../src/shell/open-deploy.ts";
import { useStudioStore } from "../src/store.ts";
import { DEFAULT_CATALOG, computeStudioReadiness } from "../src/types.ts";
import type { BlueprintState } from "../src/types.ts";

const blueprint = (bricks: Array<{ id: string; config?: Record<string, string | number | boolean> }>): BlueprintState => ({
  schemaVersion: 2,
  project: "acme-saas",
  identity: "stub",
  bricks: bricks.map((b) => ({ id: b.id, config: b.config ?? {} })),
  entities: [],
  workflows: [],
  secretRefs: [],
});

const WALLET = [{ id: "multi-workspace" }, { id: "credit-wallet", config: { creditsPerUnit: 1, minOrderAmount: 1 } }];

function signIn(role: "owner" | "viewer", brickId: string, panel: "settings" | "about" | "upgrades" = "settings", extra: Record<string, unknown> = {}) {
  const state = blueprint(WALLET);
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
    activeProjectId: "acme-saas",
    projectState: state,
    readiness: computeStudioReadiness(state, DEFAULT_CATALOG),
    currentRevision: 7,
    activeNav: "bricks",
    selection: { kind: "brick", id: brickId },
    view: { ...DEFAULT_VIEW, brickPanel: panel },
    ...extra,
  });
}

const MARKUP = "<b>Breaking</b>: the ledger keeps cents";

function upgrades(envName: string, extra: Partial<EnvironmentUpgradesPayload> = {}): EnvironmentUpgradesPayload {
  return {
    project: "acme-saas",
    envName,
    catalogVersion: "f".repeat(64),
    deployed: { buildHash: "a".repeat(64), revision: 6 },
    upgradeAvailable: true,
    highest: "major",
    bricks: [{ id: "credit-wallet", from: "1.4.0", to: "2.0.0", kind: "major" }],
    requiresAcknowledgement: ["credit-wallet@2"],
    review: {
      bricks: [
        {
          id: "credit-wallet",
          from: "1.4.0",
          to: "2.0.0",
          kind: "major",
          acknowledgement: { key: "credit-wallet@2", acknowledged: false },
          changelog: [{ version: "2.0.0", notes: MARKUP }],
          migrations: [],
          settings: [],
          settingErrors: [],
        },
      ],
    },
    ...extra,
  };
}

const NOT_DEPLOYED = upgrades("production", {
  deployed: null,
  upgradeAvailable: false,
  highest: null,
  bricks: [],
  requiresAcknowledgement: [],
  review: { bricks: [] },
});

/** Answers the upgrades route per environment (a function may fail it); every other request goes on as before. */
function stubUpgrades(answers: Record<string, () => Response>) {
  const original = globalThis.fetch;
  const calls: Array<{ url: string; signal: AbortSignal | null | undefined }> = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    const match = /\/environments\/(preview|production)\/upgrades/.exec(url);
    if (match) {
      calls.push({ url, signal: init?.signal });
      return Promise.resolve(answers[match[1]!]!());
    }
    return original(input, init);
  });
  return { spy, calls };
}

const json =
  (body: unknown, status = 200) =>
  () =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const panel = () => document.querySelector<HTMLElement>("[data-slot=inspector]")!;

describe("the inspector tab in the URL (story 10.5)", () => {
  const nav = (over: Partial<StudioNavigationState>): StudioNavigationState => ({
    activeOrgId: "org_1",
    orgs: [],
    activeProjectId: "acme-saas",
    activeNav: "bricks",
    selection: { kind: "brick", id: "credit-wallet" },
    activeWorkflowId: null,
    runHistoryDrawerOpen: false,
    activeProposalId: null,
    requestedProposalId: null,
    view: DEFAULT_VIEW,
    ...over,
  });

  it("parses panel, mirrors it into the view, and writes it only while a brick is open", () => {
    expect(bricksSearchSchema.parse({ panel: "upgrades" })).toMatchObject({ panel: "upgrades" });
    expect(bricksSearchSchema.parse({ panel: "settings" }).panel).toBeUndefined();
    expect(bricksSearchSchema.parse({ panel: "apply" }).panel).toBeUndefined();
    expect(viewFromSearch("bricks", { panel: "about" }, DEFAULT_VIEW).brickPanel).toBe("about");
    expect(viewFromSearch("bricks", {}, { ...DEFAULT_VIEW, brickPanel: "about" }).brickPanel).toBe("settings");
    const view = { ...DEFAULT_VIEW, brickPanel: "upgrades" as const };
    expect(hrefForState(nav({ view }))).toBe("/p/acme-saas/bricks/credit-wallet?panel=upgrades");
    expect(hrefForState(nav({ view: { ...view, bricksTab: "catalog" } }))).toBe("/p/acme-saas/bricks/credit-wallet?tab=catalog&panel=upgrades");
    // No dead param: without a brick open, no panel.
    expect(hrefForState(nav({ view, selection: null }))).toBe("/p/acme-saas/bricks");
  });

  it("drops panel from a link without a brick, and keeps it with one", () => {
    let thrown: unknown;
    try {
      correctBricksSearch({ location: { pathname: "/p/acme-saas/bricks", search: { panel: "about", q: "wallet" } } });
    } catch (error) {
      thrown = error;
    }
    expect(isRedirect(thrown)).toBe(true);
    expect((thrown as { options: { href: string } }).options.href).toBe("/p/acme-saas/bricks?q=wallet");
    expect(() => correctBricksSearch({ location: { pathname: "/p/acme-saas/bricks/credit-wallet", search: { panel: "about" } } })).not.toThrow();
  });

  it("resets the tab when the project switches", () => {
    signIn("owner", "credit-wallet", "upgrades");
    useStudioStore.getState().applyRoute({ nav: "bricks", project: "beta-app", selection: { kind: "brick", id: "credit-wallet" }, search: {} });
    expect(useStudioStore.getState().view.brickPanel).toBe("settings");
  });
});

describe("the upgrades data (story 10.5)", () => {
  it("keys each environment under the project", () => {
    expect(environmentUpgradesKey("acme-saas", "production")).toEqual(["p", "acme-saas", "upgrades", "production"]);
  });

  it("reads the brick's move, class and notes, or says it is current or not deployed", () => {
    expect(brickUpgrade(upgrades("preview"), "credit-wallet")).toEqual({
      state: "upgrade",
      kind: "major",
      from: "1.4.0",
      to: "2.0.0",
      notes: [{ version: "2.0.0", notes: MARKUP }],
      needsAcknowledgement: true,
    });
    expect(brickUpgrade(upgrades("preview"), "multi-workspace")).toEqual({ state: "current" });
    expect(brickUpgrade(NOT_DEPLOYED, "credit-wallet")).toEqual({ state: "not-deployed" });
    // The moves list only the deployed lock's bricks: one the lock lacks (turned on since the deploy) is not current.
    const deployed = upgrades("preview", { bricks: [], review: { bricks: [] }, deployedBricks: ["multi-workspace"], missing: ["old-brick"] });
    expect(brickUpgrade(deployed, "multi-workspace")).toEqual({ state: "current" });
    expect(brickUpgrade(deployed, "credit-wallet")).toEqual({ state: "brick-not-deployed" });
    expect(brickUpgrade(deployed, "old-brick")).toEqual({ state: "retired" });
    expect(brickUpgrade(upgrades("preview", { bricks: [{ id: "credit-wallet", from: "3.0.0", to: "2.0.0", kind: "downgrade" }] }), "credit-wallet")).toEqual({
      state: "downgrade",
      from: "3.0.0",
      to: "2.0.0",
    });
  });
});

describe("the brick inspector's About, Upgrades and footer (story 10.5)", () => {
  beforeEach(() => {
    // InspectorLayout measures its panels.
    globalThis.ResizeObserver ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("About shows what the brick is for, its maturity with the reason, its version, and what it provides and requires; a tab adds a history entry", () => {
    signIn("owner", "credit-wallet");
    const original = useStudioStore.getState().setView;
    const setView = vi.fn<typeof original>((patch, options) => original(patch, options));
    useStudioStore.setState({ setView });
    render(<StudioApp />);
    fireEvent.click(within(panel()).getByRole("tab", { name: "About" }));
    // Pushed, not replaced: Back returns to Settings.
    expect(setView).toHaveBeenCalledWith({ brickPanel: "about" });
    expect(useStudioStore.getState().view.brickPanel).toBe("about");
    const about = screen.getByTestId("brick-about");
    const manifest = DEFAULT_CATALOG["credit-wallet"]!;
    expect(about.textContent).toContain(manifest.ui!.summary);
    expect(within(screen.getByTestId("brick-about-maturity")).getByText("Beta")).toBeTruthy();
    expect(screen.getByTestId("brick-about-version").textContent).toBe(`Version ${manifest.version}`);
    expect(within(about).getByRole("list", { name: "Provides" }).textContent).toContain(manifest.provides[0]);
    expect(within(about).getByRole("list", { name: "Requires" }).textContent).toContain(manifest.requires[0]);
    // Settings' form is not on About.
    expect(screen.queryByTestId("inspector-brick-settings")).toBeNull();
  });

  it("Upgrades shows a major move with its notes as text in each environment, and a link to Deploys' Upgrades, never an apply action", async () => {
    const { calls } = stubUpgrades({ preview: json(upgrades("preview")), production: json(NOT_DEPLOYED) });
    signIn("owner", "credit-wallet", "upgrades");
    const opened = vi.fn();
    window.addEventListener(OPEN_DEPLOY_EVENT, opened);
    render(<StudioApp />);
    const preview = await screen.findByTestId("brick-upgrade-preview");
    await waitFor(() => expect(preview.querySelector("[data-upgrade-kind=major]")).not.toBeNull());
    expect(within(preview).getByText("Major upgrade")).toBeTruthy();
    expect(within(preview).getByLabelText("From version 1.4.0 to 2.0.0")).toBeTruthy();
    expect(within(preview).getByText(/acknowledge it first/)).toBeTruthy();
    // Notes are markdown from a changelog: text, never markup.
    expect(screen.getByTestId("brick-upgrade-notes-preview").textContent).toContain(MARKUP);
    expect(screen.getByTestId("brick-upgrade-notes-preview").querySelector("b")).toBeNull();
    await waitFor(() => expect(screen.getByTestId("brick-upgrade-production").textContent).toContain("Not deployed to Production yet."));
    expect(within(panel()).queryByRole("button", { name: /apply|upgrade now/i })).toBeNull();
    // Each request carries the query's abort signal.
    expect(calls.map((c) => c.url)).toEqual(
      expect.arrayContaining([expect.stringContaining("/environments/preview/upgrades"), expect.stringContaining("/environments/production/upgrades")]),
    );
    expect(calls.every((c) => c.signal instanceof AbortSignal)).toBe(true);
    // Story 11.23: the Deploys page at its Upgrades (every environment's list, its Review into the deploy plan).
    // Review fix 4: at its Upgrades, not just the page (the section is set before the page changes).
    const pages: Array<[string, string]> = [];
    const stop = useStudioStore.subscribe((st) => pages.push([st.activeNav, st.view.deploysSection]));
    fireEvent.click(screen.getByTestId("brick-upgrade-open-deploy-preview"));
    stop();
    await waitFor(() => expect(useStudioStore.getState().activeNav).toBe("deploys"));
    expect(pages).toContainEqual(["deploys", "upgrades"]);
    expect(await screen.findByTestId("view-deploys")).toBeTruthy();
    expect(opened).not.toHaveBeenCalled();
    window.removeEventListener(OPEN_DEPLOY_EVENT, opened);
  });

  it("a failed check says so in a sentence with Try again, and no bare code", async () => {
    stubUpgrades({
      preview: json({ error: { code: "DEPLOYED_LOCK_UNREADABLE", message: "lock unreadable" } }, 422),
      production: json(upgrades("production", { bricks: [], review: { bricks: [] } })),
    });
    signIn("owner", "credit-wallet", "upgrades");
    render(<StudioApp />);
    const preview = await screen.findByTestId("brick-upgrade-preview");
    await waitFor(() => expect(preview.textContent).toContain("Couldn't check Preview for upgrades."));
    expect(preview.textContent).toContain("Studio couldn't read what's live in this environment.");
    expect(preview.textContent).not.toContain("DEPLOYED_LOCK_UNREADABLE");
    expect(within(preview).getByRole("button", { name: "Try again" })).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("brick-upgrade-production").textContent).toContain("Up to date in Production."));
  });

  it("a brick turned on since the last deploy is not deployed there yet, not up to date", async () => {
    const lacking = upgrades("preview", { bricks: [], review: { bricks: [] }, deployedBricks: ["multi-workspace"] });
    stubUpgrades({ preview: json(lacking), production: json(NOT_DEPLOYED) });
    signIn("owner", "credit-wallet", "upgrades");
    render(<StudioApp />);
    const preview = await screen.findByTestId("brick-upgrade-preview");
    await waitFor(() => expect(preview.textContent).toContain("This brick isn't deployed to Preview yet. The next deploy adds it."));
    expect(preview.textContent).not.toContain("Up to date");
  });

  it("the footer's Turn off opens the turn-off sheet; with an edit pending it says to save or discard first", async () => {
    signIn("owner", "credit-wallet", "about");
    render(<StudioApp />);
    const turnOff = within(panel()).getByTestId("brick-inspector-turn-off");
    fireEvent.click(turnOff);
    expect(await screen.findByRole("dialog", { name: "Turn off Ledger & Credit Wallet" })).toBeTruthy();
    fireEvent.click(screen.getByTestId("brick-disable-cancel"));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Turn off Ledger & Credit Wallet" })).toBeNull());

    fireEvent.click(within(panel()).getByRole("tab", { name: "Settings" }));
    const amount = within(screen.getByTestId("inspector-setting-minOrderAmount")).getByRole("textbox");
    fireEvent.change(amount, { target: { value: "100" } });
    await waitFor(() => expect(within(panel()).getByTestId("brick-inspector-turn-off").getAttribute("aria-disabled")).toBe("true"));
    expect(within(panel()).getByText("Save or discard your changes first.", { exact: false })).toBeTruthy();
  });

  const diffState = () => {
    const state = useStudioStore.getState().projectState!;
    return { fromRev: 6, toRev: 7, diff: computeSemanticDiff(state as never, state as never), fromState: state, toState: state };
  };
  it.each([
    ["another change is saving", () => ({ isMutating: true }), "Another change is still saving."],
    ["comparing revisions", () => ({ canvasVisualDiff: diffState() }), "You're comparing revisions. Close the comparison to change this brick."],
    ["a replay is open", () => ({ view: { ...DEFAULT_VIEW, replayRun: "run_1" } }), "You're looking at a past run. Exit the replay to change this brick."],
    ["a suggested change is previewed", () => ({ activeProposalId: "prop_1" }), "You're previewing a suggested change. Exit the preview to make changes."],
  ])("Turn off and Settings are off with the reason while %s", (_label, patch, reason) => {
    signIn("owner", "credit-wallet");
    useStudioStore.setState(patch() as never);
    render(<StudioApp />);
    expect(within(panel()).getByTestId("brick-inspector-turn-off").getAttribute("aria-disabled")).toBe("true");
    expect(within(panel()).getAllByText(reason, { exact: false }).length).toBeGreaterThan(0);
    if (reason !== "Another change is still saving.") {
      expect(screen.getByTestId("inspector-setting-minOrderAmount").textContent).toContain(reason);
    }
  });

  it("a jump to a field opens Settings once; a tab picked afterwards stays", async () => {
    signIn("owner", "credit-wallet", "about");
    render(<StudioApp />);
    useStudioStore.getState().setHighlightedInspectorField("minOrderAmount");
    await waitFor(() => expect(useStudioStore.getState().view.brickPanel).toBe("settings"));
    await waitFor(() => expect(document.activeElement).toBe(within(screen.getByTestId("inspector-highlighted-field")).getByRole("textbox")));
    // The highlight stays (the field keeps its mark), but it does not pull the tab back.
    fireEvent.click(within(panel()).getByRole("tab", { name: "Upgrades" }));
    await waitFor(() => expect(useStudioStore.getState().view.brickPanel).toBe("upgrades"));
    useStudioStore.getState().setView({ brickPanel: "about" });
    await new Promise((r) => setTimeout(r, 20));
    expect(useStudioStore.getState().view.brickPanel).toBe("about");
  });

  it("a viewer sees no Turn off, only the reason", () => {
    signIn("viewer", "credit-wallet");
    render(<StudioApp />);
    expect(within(panel()).queryByTestId("brick-inspector-turn-off")).toBeNull();
    expect(within(panel()).getByTestId("brick-inspector-turn-off-reason").textContent).not.toBe("");
  });

  it("an off brick has no Turn off", () => {
    signIn("owner", "rbac-policy");
    render(<StudioApp />);
    expect(within(panel()).queryByTestId("brick-inspector-turn-off")).toBeNull();
    expect(within(panel()).queryByTestId("brick-inspector-turn-off-reason")).toBeNull();
  });
});
