// Story 7.8 (AD-1, AD-2): real URLs. The search schemas (invalid -> default, default omitted, unknown dropped), the URL
// the store's state maps to, where old `?nav=` links redirect, and the bridge the store navigates through.
import { createEmptyBlueprint } from "@tangebricks/blueprint";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_VIEW,
  WALLET_LEDGER_ID,
  correctDataSearch,
  dataSearchSchema,
  hrefForState,
  isSafeRedirect,
  legacyRedirectHref,
  overviewSearchSchema,
  pageSearchSchema,
  registerStudioNavigator,
  canonicalPath,
  correctWorkflowsSearch,
  sameSearch,
  signInSearchSchema,
  viewFromSearch,
  workflowsSearchSchema,
  monitorSearchSchema,
  connectedSearchSchema,
} from "../src/navigation.ts";
import type { StudioNavigationState } from "../src/navigation.ts";
import { useStudioStore } from "../src/store.ts";
import type { ProposalRecord, StudioOrg, StudioProjectSummary } from "../src/types.ts";

const ORGS: StudioOrg[] = [
  { id: "org_a", slug: "a", name: "A", role: "owner" },
  { id: "org_b", slug: "b", name: "B", role: "owner" },
];
const PROJECTS: StudioProjectSummary[] = [
  { project: "acme-saas", orgId: "org_a", revision: 2, semanticHash: "h", updatedAt: "2026-12-04T00:00:00.000Z" },
  { project: "beta-app", orgId: "org_b", revision: 1, semanticHash: "h", updatedAt: "2026-12-04T00:00:00.000Z" },
];

function navState(patch: Partial<StudioNavigationState> = {}): StudioNavigationState {
  return {
    activeOrgId: "org_a",
    orgs: ORGS,
    activeProjectId: "acme-saas",
    activeNav: "overview",
    selection: null,
    activeWorkflowId: null,
    runHistoryDrawerOpen: false,
    activeProposalId: null,
    requestedProposalId: null,
    view: DEFAULT_VIEW,
    ...patch,
  };
}

describe("search schemas", () => {
  it("drops an invalid value, a default value and an unknown param", () => {
    // Story 8.8: the Overview's old health panel params are unknown now, and dropped like any other.
    expect(overviewSearchSchema.parse({ healthEnv: "production", healthWindow: "24h", env: "preview", nav: "data", project: "x" })).toEqual({
      proposal: undefined,
      newProject: undefined,
      env: undefined,
    });
    // Story 10.7: Records is the Data page's default tab. An old link's sub-tab and `browse` pass the schema, so the
    // route's beforeLoad can correct them (see "old links").
    expect(dataSearchSchema.parse({ tab: "records", env: "preview", ws: "", bogus: "1" })).toEqual({
      proposal: undefined,
      newProject: undefined,
      tab: undefined,
      env: undefined,
      ws: undefined,
      browse: undefined,
    });
    expect(dataSearchSchema.parse({ tab: "fields", env: "production" })).toMatchObject({ tab: "fields", env: "production" });
    expect(dataSearchSchema.parse({ tab: "ledger", browse: "orders" })).toMatchObject({ tab: "ledger", browse: "orders" });
    expect(workflowsSearchSchema.parse({ drawer: "sideways", step: "node-1" })).toMatchObject({ drawer: undefined, step: "node-1" });
    // Story 11.8: the logs drawer and its `log*` facets are Monitor's Logs tab's now.
    // (`drawer=logs` passes validation only to be redirected to Monitor's Logs tab; the view has no logs drawer.)
    expect(viewFromSearch("workflows", workflowsSearchSchema.parse({ drawer: "logs", logLevel: "error" }), DEFAULT_VIEW).drawerTab).toBe("runs");
    expect(workflowsSearchSchema.parse({ logLevel: "error", liveTail: "0" })).not.toHaveProperty("logLevel");
    expect(monitorSearchSchema.parse({ tab: "logs", level: "loud", run: "run_7" })).toMatchObject({ tab: "logs", level: undefined, run: "run_7" });
    expect(monitorSearchSchema.parse({ tab: "logs", level: "error" })).toMatchObject({ level: "error" });
    expect(pageSearchSchema.parse({ proposal: "prop_1", tab: "browser" })).toEqual({ proposal: "prop_1", newProject: undefined });
  });

  it("keeps free text exactly as typed (no trimming that would fight the input)", () => {
    expect(monitorSearchSchema.parse({ tab: "logs", q: "charge " }).q).toBe("charge ");
  });

  it("story 11.19: the Connected apps page keeps its app and window (7 days by default; an unknown window is dropped)", () => {
    expect(connectedSearchSchema.parse({ app: "cpj_shop", window: "30d" })).toMatchObject({ app: "cpj_shop", window: "30d" });
    expect(connectedSearchSchema.parse({ app: "cpj_shop", window: "7d" }).window).toBeUndefined();
    expect(connectedSearchSchema.parse({ window: "1y" }).window).toBeUndefined();
    const view = viewFromSearch("connected", connectedSearchSchema.parse({ app: "cpj_shop", window: "24h" }), DEFAULT_VIEW);
    expect([view.connectedApp, view.connectedWindow]).toEqual(["cpj_shop", "24h"]);
    expect(viewFromSearch("connected", connectedSearchSchema.parse({}), view)).toMatchObject({ connectedApp: "", connectedWindow: "7d" });
  });

  it("only returns to a path inside Studio after sign-in", () => {
    expect(isSafeRedirect("/p/acme-saas/data/invoices?tab=browser")).toBe(true);
    expect(isSafeRedirect("//evil.example")).toBe(false);
    expect(isSafeRedirect("/\\evil.example")).toBe(false);
    expect(isSafeRedirect("https://evil.example/")).toBe(false);
    expect(isSafeRedirect("/sign-in?redirect=/")).toBe(false);
    expect(signInSearchSchema.parse({ redirect: "https://evil.example" })).toEqual({ redirect: undefined });
  });

  it("rejects a redirect with any control character or a backslash anywhere (story 7.14 review)", () => {
    for (const code of [0x00, 0x01, 0x09, 0x0a, 0x0d, 0x1f, 0x7f]) {
      expect(isSafeRedirect(`/${String.fromCharCode(code)}/evil.example`)).toBe(false);
      expect(isSafeRedirect(`/p/acme${String.fromCharCode(code)}`)).toBe(false);
    }
    expect(isSafeRedirect("/p/acme\\evil")).toBe(false);
    expect(isSafeRedirect("/p/acme/data?q=a\\b")).toBe(false);
    expect(isSafeRedirect("/p/acme/data?q=a%20b#top")).toBe(true);
    expect(isSafeRedirect("/p/acme-saas/overview")).toBe(true);
  });

  it("compares search params in any order and ignores empty ones", () => {
    expect(sameSearch({ a: "1", b: "2" }, { b: "2", a: "1", c: undefined })).toBe(true);
    expect(sameSearch({ a: "1" }, { a: "2" })).toBe(false);
  });
});

describe("the URL of the store's state", () => {
  it("puts the page and the selected object in the path", () => {
    expect(hrefForState(navState())).toBe("/p/acme-saas/overview");
    expect(hrefForState(navState({ activeNav: "bricks", selection: { kind: "brick", id: "credit-wallet" } }))).toBe("/p/acme-saas/bricks/credit-wallet");
    expect(hrefForState(navState({ activeNav: "data", selection: { kind: "entity", id: "invoices" } }))).toBe("/p/acme-saas/data/invoices");
    expect(hrefForState(navState({ activeNav: "workflows", selection: { kind: "workflow", id: "wf-billing" } }))).toBe("/p/acme-saas/workflows/wf-billing");
    expect(hrefForState(navState({ activeNav: "workflows", selection: { kind: "node", id: "node-pick", workflowId: "wf-billing" } }))).toBe(
      "/p/acme-saas/workflows/wf-billing?step=node-pick",
    );
    expect(hrefForState(navState({ activeNav: "history", selection: { kind: "revision", id: "2" } }))).toBe("/p/acme-saas/history/2");
    expect(hrefForState(navState({ activeNav: "connections" }))).toBe("/p/acme-saas/connections");
    expect(hrefForState(navState({ activeNav: "connected" }))).toBe("/o/org_a/connected");
  });

  it("leaves a selection of another page's kind out of the path", () => {
    expect(hrefForState(navState({ activeNav: "overview", selection: { kind: "brick", id: "credit-wallet" } }))).toBe("/p/acme-saas/overview");
    expect(hrefForState(navState({ activeNav: "data", selection: { kind: "brick", id: "credit-wallet" } }))).toBe("/p/acme-saas/data");
  });

  it("puts how the page is viewed in the search, omitting defaults", () => {
    const view = {
      ...DEFAULT_VIEW,
      dataTab: "records" as const,
      browserWorkspace: "ws_1",
      monitorLogs: { ...DEFAULT_VIEW.monitorLogs, level: "error" as const, brickId: "credit-wallet" },
    };
    expect(hrefForState(navState({ activeNav: "data", selection: { kind: "entity", id: "invoices" }, view: { ...view, environment: "production" } }))).toBe(
      "/p/acme-saas/data/invoices?env=production&ws=ws_1",
    );
    expect(hrefForState(navState({ activeNav: "overview", view }))).toBe("/p/acme-saas/overview");
    // Story 11.8: the Logs tab's filters, only on the Logs tab.
    expect(hrefForState(navState({ activeNav: "monitor", view: { ...view, monitorTab: "logs" } }))).toBe(
      "/p/acme-saas/monitor?tab=logs&level=error&brick=credit-wallet",
    );
    expect(hrefForState(navState({ activeNav: "monitor", view }))).toBe("/p/acme-saas/monitor");
    expect(hrefForState(navState({ activeNav: "workflows", view, runHistoryDrawerOpen: false }))).toBe("/p/acme-saas/workflows");
  });

  it("keeps a proposal review on the current page", () => {
    expect(hrefForState(navState({ activeNav: "bricks", activeProposalId: "prop_1" }))).toBe("/p/acme-saas/bricks?proposal=prop_1");
    expect(hrefForState(navState({ activeNav: "bricks", requestedProposalId: "prop_2" }))).toBe("/p/acme-saas/bricks?proposal=prop_2");
  });

  it("has no URL without a project (or, for an org page, an org)", () => {
    expect(hrefForState(navState({ activeProjectId: null }))).toBeNull();
    expect(hrefForState(navState({ activeNav: "connected", activeOrgId: null, orgs: [] }))).toBeNull();
  });

  it("round-trips: a page's search mirrored into the view gives back the same URL", () => {
    const search = monitorSearchSchema.parse({
      tab: "logs",
      level: "warn",
      workflow: "wf-billing",
      run: "run_7",
      node: "charge",
      ws: "ws_1",
      brick: "b",
      q: "timeout",
      env: "production",
    });
    const view = viewFromSearch("monitor", search, DEFAULT_VIEW);
    expect(hrefForState(navState({ activeNav: "monitor", view }))).toBe(
      "/p/acme-saas/monitor?tab=logs&level=warn&ws=ws_1&brick=b&workflow=wf-billing&run=run_7&node=charge&q=timeout&env=production",
    );
  });
});

describe("story 9.8: the runs drawer and the replayed run", () => {
  const runsView = {
    ...DEFAULT_VIEW,
    drawerTab: "runs" as const,
    replayRun: "run_7",
    runsStatus: "failed" as const,
    runsTrigger: "webhook" as const,
    runsSince: "24h" as const,
  };

  it("writes the replayed run, and the drawer's filters only while the runs drawer is open", () => {
    const replaying = { activeNav: "workflows" as const, selection: { kind: "node" as const, id: "charge", workflowId: "wf-billing" } };
    expect(hrefForState(navState({ ...replaying, view: runsView, runHistoryDrawerOpen: true }))).toBe(
      "/p/acme-saas/workflows/wf-billing?step=charge&drawer=runs&run=run_7&runStatus=failed&runTrigger=webhook&runSince=24h",
    );
    // Closed: no dead filter params; the replay stays.
    expect(hrefForState(navState({ ...replaying, view: runsView, runHistoryDrawerOpen: false }))).toBe(
      "/p/acme-saas/workflows/wf-billing?step=charge&run=run_7",
    );
    // Another page never carries them.
    expect(hrefForState(navState({ activeNav: "history", view: runsView, runHistoryDrawerOpen: true }))).toBe("/p/acme-saas/history");
  });

  it("round-trips the drawer's search, and drops filters without the runs drawer and unknown values", () => {
    const search = workflowsSearchSchema.parse({ drawer: "runs", run: "run_7", runStatus: "failed", runTrigger: "brick-event", runSince: "7d" });
    const view = viewFromSearch("workflows", search, DEFAULT_VIEW);
    expect(view).toMatchObject({ replayRun: "run_7", runsStatus: "failed", runsTrigger: "brick-event", runsSince: "7d" });
    expect(hrefForState(navState({ activeNav: "workflows", view, runHistoryDrawerOpen: true }))).toBe(
      "/p/acme-saas/workflows?drawer=runs&run=run_7&runStatus=failed&runTrigger=brick-event&runSince=7d",
    );
    expect(workflowsSearchSchema.parse({ runStatus: "sideways", runSince: "1y", runTrigger: "fax" })).toMatchObject({
      runStatus: undefined,
      runSince: undefined,
      runTrigger: undefined,
    });
    expect(viewFromSearch("workflows", workflowsSearchSchema.parse({ runStatus: "failed" }), DEFAULT_VIEW).runsStatus).toBe("");
  });

  it("corrects a link whose filters have no runs drawer, with a replace", () => {
    const thrown = (() => {
      try {
        correctWorkflowsSearch({ location: { pathname: "/p/acme-saas/workflows/wf-billing", search: { runStatus: "failed", run: "run_7" } } });
      } catch (redirect) {
        return redirect as { options?: { href?: string; replace?: boolean }; href?: string; replace?: boolean };
      }
      return null;
    })();
    expect(thrown).not.toBeNull();
    const target = thrown?.options ?? thrown;
    expect(target?.href).toBe("/p/acme-saas/workflows/wf-billing?run=run_7");
    expect(target?.replace).toBe(true);
    // A canonical link passes.
    expect(() => correctWorkflowsSearch({ location: { pathname: "/p/acme-saas/workflows", search: { drawer: "runs", runStatus: "failed" } } })).not.toThrow();
  });

  it("story 11.8: sends an old logs drawer link to Monitor's Logs tab with its filters, with a replace", () => {
    const target = (search: Record<string, unknown>, pathname = "/p/acme-saas/workflows/wf-billing") => {
      try {
        correctWorkflowsSearch({ location: { pathname, search } });
      } catch (redirect) {
        const r = redirect as { options?: { href?: string; replace?: boolean }; href?: string; replace?: boolean };
        return r.options ?? r;
      }
      return null;
    };
    expect(
      target({
        drawer: "logs",
        logEnv: "production",
        logLevel: "error",
        logWs: "ws_1",
        logBrick: "b",
        logWf: "wf",
        logRunId: "r1",
        logNodeId: "n1",
        logQ: "x",
        liveTail: "0",
        step: "s",
        proposal: "p1",
      }),
    ).toMatchObject({
      href: "/p/acme-saas/monitor?tab=logs&level=error&ws=ws_1&brick=b&workflow=wf&run=r1&node=n1&q=x&env=production&proposal=p1",
      replace: true,
    });
    expect(target({ drawer: "logs", logLevel: "all" }, "/p/acme-saas/workflows")?.href).toBe("/p/acme-saas/monitor?tab=logs");
  });
});

describe("old links", () => {
  const ctx = { projects: PROJECTS, orgs: ORGS, activeProjectId: null, activeOrgId: "org_a" };

  it("redirects ?nav= and ?project= to the page's own URL", () => {
    expect(legacyRedirectHref({ nav: "data", project: "acme-saas" }, ctx)).toBe("/p/acme-saas/data");
    expect(legacyRedirectHref({ nav: "workflows", project: "beta-app" }, ctx)).toBe("/p/beta-app/workflows");
    expect(legacyRedirectHref({ nav: "connected", project: "beta-app" }, ctx)).toBe("/o/org_b/connected");
  });

  it("opens the Overview for an unknown nav, and the first project when none is named", () => {
    expect(legacyRedirectHref({ nav: "settings", project: "acme-saas" }, ctx)).toBe("/p/acme-saas/overview");
    expect(legacyRedirectHref({}, ctx)).toBe("/p/acme-saas/overview");
    expect(legacyRedirectHref({}, { ...ctx, activeProjectId: "beta-app" })).toBe("/p/beta-app/overview");
  });

  it("sends ?drawer=logs on through the workflows page (which opens Monitor's Logs tab) and carries the other params", () => {
    expect(legacyRedirectHref({ drawer: "logs" }, ctx)).toBe("/p/acme-saas/workflows?drawer=logs");
    expect(legacyRedirectHref({ nav: "workflows", drawer: "logs", logLevel: "error", proposal: "prop_1" }, ctx)).toBe(
      "/p/acme-saas/workflows?drawer=logs&logLevel=error&proposal=prop_1",
    );
    expect(legacyRedirectHref({ newProject: "invoice-ui", benchmark: "" }, ctx)).toBe("/p/acme-saas/overview?newProject=invoice-ui");
  });

  it("has nowhere to go without a project", () => {
    expect(legacyRedirectHref({ nav: "data" }, { ...ctx, projects: [] })).toBeNull();
  });

  /** Where the Data route's `beforeLoad` sends a URL; null when it is already right. */
  function dataCorrection(pathname: string, search: Record<string, unknown>): string | null {
    try {
      correctDataSearch({ location: { pathname, search } });
      return null;
    } catch (thrown) {
      return (thrown as { options?: { href?: string }; href?: string }).options?.href ?? (thrown as { href?: string }).href ?? "redirect";
    }
  }

  it("story 10.7: corrects the Data page's old sub-tabs to its new places", () => {
    expect(dataCorrection("/p/acme-saas/data/invoices", { tab: "schema" })).toBe("/p/acme-saas/data/invoices?tab=fields");
    expect(dataCorrection("/p/acme-saas/data/invoices", { tab: "browser", ws: "ws_1", env: "production" })).toBe(
      "/p/acme-saas/data/invoices?env=production&ws=ws_1",
    );
    expect(dataCorrection("/p/acme-saas/data", { tab: "browser", browse: "orders" })).toBe("/p/acme-saas/data/orders");
    expect(dataCorrection("/p/acme-saas/data/invoices", { tab: "ledger", ws: "ws_1" })).toBe(`/p/acme-saas/data/${WALLET_LEDGER_ID}`);
    expect(dataCorrection("/p/acme-saas/data/invoices", { browse: "orders" })).toBe("/p/acme-saas/data/invoices");
    expect(dataCorrection("/p/acme-saas/data/invoices", { tab: "bogus", nav: "data" })).toBe("/p/acme-saas/data/invoices");
    expect(dataCorrection("/p/acme-saas/data/invoices", { tab: "api" })).toBeNull();
    // An old browser link's `browse` names the table it showed, so it wins over the path's.
    expect(dataCorrection("/p/acme-saas/data/invoices", { tab: "browser", browse: "orders", ws: "ws_1" })).toBe("/p/acme-saas/data/orders?ws=ws_1");
    // The old Schema tab had no workspace; the wallet ledger has no tabs.
    expect(dataCorrection("/p/acme-saas/data/invoices", { tab: "schema", ws: "ws_1" })).toBe("/p/acme-saas/data/invoices?tab=fields");
    expect(dataCorrection("/p/acme-saas/data", { tab: "ledger", env: "production" })).toBe(`/p/acme-saas/data/${WALLET_LEDGER_ID}?env=production`);
  });

  it("story 10.7: a Data URL keeps no dead params (a tab only on a table, a workspace only on Records and the wallet ledger)", () => {
    // Story 10.11: the wallet ledger reads its workspace from `ws`.
    expect(dataCorrection(`/p/acme-saas/data/${WALLET_LEDGER_ID}`, { tab: "fields", ws: "ws_1" })).toBe(`/p/acme-saas/data/${WALLET_LEDGER_ID}?ws=ws_1`);
    expect(dataCorrection(`/p/acme-saas/data/${WALLET_LEDGER_ID}`, { ws: "ws_1" })).toBeNull();
    expect(dataCorrection("/p/acme-saas/data", { tab: "api", ws: "ws_1" })).toBe("/p/acme-saas/data");
    expect(dataCorrection("/p/acme-saas/data/invoices", { tab: "fields", ws: "ws_1" })).toBe("/p/acme-saas/data/invoices?tab=fields");
    expect(dataCorrection("/p/acme-saas/data/invoices", { ws: "ws_1" })).toBeNull();
    expect(dataCorrection(`/p/acme-saas/data/${WALLET_LEDGER_ID}`, {})).toBeNull();
  });

  it("story 10.7: a table named data is a table, not the page", () => {
    expect(dataCorrection("/p/acme-saas/data/data", { tab: "schema" })).toBe("/p/acme-saas/data/data?tab=fields");
    expect(dataCorrection("/p/acme-saas/data/data", { tab: "fields" })).toBeNull();
    expect(dataCorrection("/p/data/data", { tab: "browser", browse: "orders" })).toBe("/p/data/data/orders");
  });

  it("story 10.7: a Data link has no dead params (no tab on the wallet ledger, a workspace only on Records and the wallet ledger)", () => {
    const view = { ...DEFAULT_VIEW, dataTab: "fields" as const, browserWorkspace: "ws_1" };
    expect(hrefForState(navState({ activeNav: "data", selection: { kind: "entity", id: "invoices" }, view }))).toBe("/p/acme-saas/data/invoices?tab=fields");
    expect(hrefForState(navState({ activeNav: "data", selection: { kind: "entity", id: WALLET_LEDGER_ID }, view }))).toBe(
      `/p/acme-saas/data/${WALLET_LEDGER_ID}?ws=ws_1`,
    );
    expect(hrefForState(navState({ activeNav: "data", selection: null, view }))).toBe("/p/acme-saas/data");
    const records = { ...view, dataTab: "records" as const };
    expect(hrefForState(navState({ activeNav: "data", selection: { kind: "entity", id: "invoices" }, view: records }))).toBe(
      "/p/acme-saas/data/invoices?ws=ws_1",
    );
    expect(hrefForState(navState({ activeNav: "data", selection: null, view: records }))).toBe("/p/acme-saas/data");
    const search = dataSearchSchema.parse({ tab: "api", ws: "ws_2" });
    expect(viewFromSearch("data", search, DEFAULT_VIEW)).toMatchObject({ dataTab: "api", browserWorkspace: "ws_2" });
  });
});

describe("the store navigates through the bridge", () => {
  let navigations: Array<{ href: string; replace: boolean }> = [];
  let unregister: () => void = () => {};

  beforeEach(() => {
    useStudioStore.getState().resetStore({ orgs: ORGS, activeOrgId: "org_a", projects: PROJECTS, activeProjectId: "acme-saas" });
    navigations = [];
    unregister = registerStudioNavigator((href, { replace }) => navigations.push({ href, replace: Boolean(replace) }));
  });

  afterEach(() => unregister());

  it("asks for the URL when the page, the selection or the view changes", () => {
    const store = useStudioStore.getState();
    store.setActiveNav("data");
    store.selectItem({ kind: "entity", id: "invoices" });
    store.setView({ dataTab: "fields" });
    store.selectItem({ kind: "brick", id: "credit-wallet" }, "bricks");
    store.selectProject("beta-app");
    expect(navigations).toEqual([
      { href: "/p/acme-saas/data", replace: false },
      { href: "/p/acme-saas/data/invoices", replace: false },
      { href: "/p/acme-saas/data/invoices?tab=fields", replace: false },
      { href: "/p/acme-saas/bricks/credit-wallet", replace: false },
      { href: "/p/beta-app/bricks", replace: false },
    ]);
  });

  it("replaces the entry for an automatic selection", () => {
    useStudioStore.getState().setActiveNav("data");
    useStudioStore.getState().selectItem({ kind: "entity", id: "invoices" }, undefined, { replace: true });
    expect(navigations.at(-1)).toEqual({ href: "/p/acme-saas/data/invoices", replace: true });
  });

  it("does not navigate while mirroring a route", () => {
    useStudioStore.getState().applyRoute({
      nav: "workflows",
      project: "acme-saas",
      selection: { kind: "node", id: "node-pick", workflowId: "wf-billing" },
      search: { drawer: "runs" },
    });
    expect(navigations).toEqual([]);
    const state = useStudioStore.getState();
    expect(state.activeNav).toBe("workflows");
    expect(state.selection).toEqual({ kind: "node", id: "node-pick", workflowId: "wf-billing" });
    expect(state.activeWorkflowId).toBe("wf-billing");
    expect(state.runHistoryDrawerOpen).toBe(true);
    expect(state.view.drawerTab).toBe("runs");
  });

  it("clears the page's own selection when the route has none, and keeps another page's", () => {
    const store = useStudioStore.getState();
    store.applyRoute({ nav: "bricks", project: "acme-saas", selection: { kind: "brick", id: "credit-wallet" }, search: {} });
    store.applyRoute({ nav: "bricks", project: "acme-saas", selection: null, search: {} });
    expect(useStudioStore.getState().selection).toBeNull();

    store.applyRoute({ nav: "bricks", project: "acme-saas", selection: { kind: "brick", id: "credit-wallet" }, search: {} });
    store.applyRoute({ nav: "overview", project: "acme-saas", selection: null, search: {} });
    expect(useStudioStore.getState().selection).toEqual({ kind: "brick", id: "credit-wallet" });

    store.applyRoute({ project: "beta-app", org: "org_b" });
    expect(useStudioStore.getState().selection).toBeNull();
    expect(useStudioStore.getState().activeOrgId).toBe("org_b");
  });

  it("drops a ?proposal= that is not a pending proposal once the proposals have loaded", async () => {
    useStudioStore.getState().applyRoute({ nav: "overview", project: "acme-saas", selection: null, search: { proposal: "prop_missing" } });
    expect(useStudioStore.getState().requestedProposalId).toBe("prop_missing");
    expect(hrefForState(useStudioStore.getState())).toBe("/p/acme-saas/overview?proposal=prop_missing");

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ proposals: [] }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    try {
      await useStudioStore.getState().loadProjectProposals();
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(useStudioStore.getState().requestedProposalId).toBeNull();
    expect(navigations.at(-1)).toEqual({ href: "/p/acme-saas/overview", replace: true });
  });
  it("drops a ?proposal= for a proposal already accepted or rejected (Back after a review), so later URLs lose it", () => {
    const accepted = { proposalId: "prop_done", project: "acme-saas", status: "accepted", ops: [] } as unknown as ProposalRecord;
    useStudioStore.setState({ proposals: [accepted], proposalsProject: "acme-saas" });
    useStudioStore.getState().applyRoute({ nav: "bricks", project: "acme-saas", selection: null, search: { proposal: "prop_done" } });
    expect(useStudioStore.getState().requestedProposalId).toBeNull();
    expect(navigations.at(-1)).toEqual({ href: "/p/acme-saas/bricks", replace: true });
    useStudioStore.getState().setActiveNav("data");
    expect(navigations.at(-1)).toEqual({ href: "/p/acme-saas/data", replace: false });
  });

  it("starts a project switch with the default view and no review of the old project", () => {
    const store = useStudioStore.getState();
    store.applyRoute({ nav: "monitor", project: "acme-saas", selection: null, search: { tab: "logs", level: "error" } });
    expect(useStudioStore.getState().view.monitorLogs.level).toBe("error");
    store.applyRoute({ nav: "workflows", project: "acme-saas", selection: null, search: { drawer: "runs" } });
    useStudioStore.setState({ activeProposalId: "prop_a", selectedProposalOpIds: ["op-1"], proposalsProject: "acme-saas" });
    useStudioStore.getState().selectProject("beta-app");
    const after = useStudioStore.getState();
    expect(after.view).toEqual(DEFAULT_VIEW);
    expect(after.activeProposalId).toBeNull();
    expect(after.selectedProposalOpIds).toEqual([]);
    expect(navigations.at(-1)?.href).toBe("/p/beta-app/workflows");

    // The same when the URL switches the project (Back to another project's page).
    useStudioStore.setState({ activeProposalId: "prop_b" });
    useStudioStore.getState().applyRoute({ nav: "overview", project: "acme-saas", selection: null, search: {} });
    expect(useStudioStore.getState().activeProposalId).toBeNull();
    expect(useStudioStore.getState().view.monitorLogs.level).toBe("");
  });

  it("story 9.4: a project switch drops the last project's revision, history and blueprint", () => {
    // A reload of /p/<project>/... picked the first project at sign-in, then the URL's: the first project's revision
    // stayed, so the env chip read r10 on a project at r3 and a live catch-up was counted from r10.
    useStudioStore.setState({ currentRevision: 10, projectState: createEmptyBlueprint("acme-saas"), revisions: [{ revision: 10 } as never] });
    useStudioStore.getState().applyRoute({ nav: "workflows", project: "fresh-app", selection: null, search: {} });
    let after = useStudioStore.getState();
    expect(after.activeProjectId).toBe("fresh-app");
    expect(after.currentRevision).toBe(0);
    expect(after.revisions).toEqual([]);
    expect(after.projectState).toBeNull();

    // A live catch-up for the new project then counts from its own revisions.
    useStudioStore.getState().applyIncomingCatchup([
      {
        project: "fresh-app",
        revision: 1,
        author: { type: "human", id: "u" },
        ops: [{ opId: "w-1", type: "add_workflow", workflow: { id: "wf-a", name: "A", nodes: [], edges: [] } }],
      },
    ] as never);
    after = useStudioStore.getState();
    expect(after.currentRevision).toBe(1);
    expect(after.projectState?.project).toBe("fresh-app");

    // Switching to a listed project starts from its summary's revision; staying on a project keeps what it has.
    useStudioStore.getState().selectProject("beta-app");
    expect(useStudioStore.getState().currentRevision).toBe(1);
    expect(useStudioStore.getState().projectState).toBeNull();
    useStudioStore.setState({ currentRevision: 4, projectState: createEmptyBlueprint("beta-app") });
    useStudioStore.getState().applyRoute({ nav: "overview", project: "beta-app", selection: null, search: {} });
    expect(useStudioStore.getState().currentRevision).toBe(4);
    expect(useStudioStore.getState().projectState?.project).toBe("beta-app");
  });

  it("follows an agent's change with a replace, not a new history entry", () => {
    useStudioStore.setState({ followAi: true, activeNav: "overview", currentRevision: 2, projectState: createEmptyBlueprint("acme-saas") });
    useStudioStore.getState().applyIncomingRevision({
      project: "acme-saas",
      revision: 3,
      author: { type: "agent", id: "claude" },
      ops: [{ opId: "a-1", type: "enable_brick", brickId: "multi-workspace", config: {} }],
    } as never);
    expect(navigations.length).toBeGreaterThan(0);
    expect(navigations.every((n) => n.replace)).toBe(true);
  });
});

describe("paths with ids holding / ? # %", () => {
  const id = "a/b?c#d%e f";
  it("encodes each id as one path segment", () => {
    expect(hrefForState(navState({ activeNav: "data", selection: { kind: "entity", id } }))).toBe("/p/acme-saas/data/a%2Fb%3Fc%23d%25e%20f");
  });

  it("compares the browser's path and the router's parsed path in one encoding", () => {
    const browser = "/p/acme-saas/data/a%2Fb%3Fc%23d%25e%20f";
    // The router's parsed pathname decodes spaces and keeps %2F, %3F, %23 and %25.
    const router = "/p/acme-saas/data/a%2Fb%3Fc%23d%25e f";
    expect(canonicalPath(router)).toBe(browser);
    expect(canonicalPath(browser)).toBe(browser);
    expect(canonicalPath("/p/acme-saas/data/a%2Fb")).not.toBe(canonicalPath("/p/acme-saas/data/a/b"));
  });
});
