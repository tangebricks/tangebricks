// Story 11.23: the Deploys page's Upgrades section. Each environment's brick upgrades (class, versions, release notes as
// text) from the upgrades API, Review opening the deploy plan at its Upgrades behind can('deploy'), a viewer's reason
// instead of Review, and `section=upgrades` opening the page there.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_VIEW, deploysSearchSchema, hrefForState, registerStudioNavigator, viewFromSearch } from "../src/navigation.ts";
import type { StudioView } from "../src/navigation.ts";
import { DeploysPage } from "../src/pages/deploys/index.tsx";
import { OPEN_DEPLOY_EVENT } from "../src/shell/open-deploy.ts";
import type { OpenDeployDetail } from "../src/shell/open-deploy.ts";
import { openDeploysUpgrades } from "../src/shell/open-upgrades.ts";
import { useStudioStore } from "../src/store.ts";

const iso = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
const MARKUP = "<b>bold</b> breaking change";

const env = (envName: "preview" | "production", deployedRev: number | null) => ({
  projectId: "acme-saas",
  orgId: "org_1",
  envName,
  target: { type: "byoc", accountId: "acct", tokenRef: "tok", envName },
  accountName: "Acme",
  deployedRev,
  currentRev: 9,
  buildHash: null,
  codeHash: null,
  graphHash: null,
  deployedAt: deployedRev === null ? null : iso(5),
  deployments: [],
  status: "active",
  updatedAt: iso(5),
});

const PREVIEW_UPGRADES = {
  project: "acme-saas",
  envName: "preview",
  catalogVersion: "2026.12",
  deployed: { buildHash: "b", revision: 9 },
  upgradeAvailable: true,
  highest: "major",
  bricks: [
    { id: "audit-trail", from: "1.4.0", to: "2.0.0", kind: "major" },
    { id: "core-auth", from: "1.0.0", to: "1.0.1", kind: "patch" },
  ],
  requiresAcknowledgement: ["audit-trail@2"],
  downgrades: [],
  review: {
    bricks: [
      {
        id: "audit-trail",
        from: "1.4.0",
        to: "2.0.0",
        kind: "major",
        acknowledgement: { key: "audit-trail@2", acknowledged: false },
        changelog: [{ version: "2.0.0", notes: MARKUP }],
        migrations: [],
        settings: [],
      },
      {
        id: "core-auth",
        from: "1.0.0",
        to: "1.0.1",
        kind: "patch",
        acknowledgement: null,
        changelog: [{ version: "1.0.1", notes: null }],
        migrations: [],
        settings: [],
      },
    ],
  },
};

const PRODUCTION_UPGRADES = {
  ...PREVIEW_UPGRADES,
  envName: "production",
  upgradeAvailable: false,
  highest: null,
  bricks: [],
  requiresAcknowledgement: [],
  review: { bricks: [] },
};

type Answer = { status: number; body: unknown };
let answers: Record<string, Answer> = {};
let requested: string[] = [];
const fetchBefore = globalThis.fetch;

function answer(path: string, body: unknown, status = 200) {
  answers[path] = { status, body };
}

function defaultAnswers() {
  answers = {};
  answer("/api/projects/acme-saas/environments", {
    project: "acme-saas",
    orgId: "org_1",
    activeToken: null,
    environments: [env("production", 7), env("preview", 9)],
    sandbox: null,
  });
  answer("/api/projects/acme-saas/environments/preview/upgrades", PREVIEW_UPGRADES);
  answer("/api/projects/acme-saas/environments/production/upgrades", PRODUCTION_UPGRADES);
}

function signIn(role: "owner" | "viewer", view: Partial<StudioView> = {}) {
  useStudioStore.getState().resetStore({
    user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
    orgs: [{ id: "org_1", slug: "acme", name: "Acme", role }],
    activeOrgId: "org_1",
    projects: [{ project: "acme-saas", orgId: "org_1", revision: 9, semanticHash: "h", updatedAt: iso(0) }],
    activeProjectId: "acme-saas",
    currentRevision: 9,
    activeNav: "deploys",
    view: { ...DEFAULT_VIEW, ...view },
  });
}

let client: QueryClient;
function renderPage() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <DeploysPage />
    </QueryClientProvider>,
  );
}

let navigations: Array<{ href: string; replace: boolean }> = [];
let unregister: () => void = () => {};

beforeEach(() => {
  defaultAnswers();
  requested = [];
  navigations = [];
  unregister = registerStudioNavigator((href, options) => navigations.push({ href, replace: Boolean(options?.replace) }));
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, "http://studio.test");
    requested.push(url.pathname);
    // AD-7: the upgrades read passes react-query's abort signal.
    if (url.pathname.endsWith("/upgrades")) expect(init?.signal).toBeInstanceOf(AbortSignal);
    const hit = answers[url.pathname];
    if (!hit) return new Promise<Response>(() => {});
    return new Response(JSON.stringify(hit.body), { status: hit.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
});

afterEach(() => {
  unregister();
  cleanup();
  globalThis.fetch = fetchBefore;
});

const ready = () => waitFor(() => expect(screen.getByTestId("view-deploys").getAttribute("data-state")).toBe("ready"));

describe("the Deploys page's Upgrades (story 11.23)", () => {
  it("lists each environment's upgrades with the class, versions and notes as text; Review opens the plan at its Upgrades", async () => {
    signIn("owner");
    renderPage();
    await ready();
    const preview = screen.getByTestId("deploys-upgrades-preview");
    const major = await within(preview).findByTestId("deploys-upgrade-preview-audit-trail");
    expect(major.getAttribute("data-upgrade-kind")).toBe("major");
    expect(within(major).getByText("Major")).toBeTruthy();
    expect(within(major).getByLabelText("From version 1.4.0 to 2.0.0")).toBeTruthy();
    expect(major.textContent).toContain("Needs your acknowledgement before it deploys.");
    // Release notes are markdown from a changelog: text, never markup.
    const notes = within(major).getByTestId("deploys-upgrade-notes-preview-audit-trail");
    expect(notes.textContent).toContain(MARKUP);
    expect(notes.querySelector("b")).toBeNull();
    const patch = within(preview).getByTestId("deploys-upgrade-preview-core-auth");
    expect(patch.getAttribute("data-upgrade-kind")).toBe("patch");
    expect(within(patch).getByText("Patch")).toBeTruthy();
    expect(patch.textContent).toContain("No release notes for 1.0.1.");
    expect(patch.textContent).not.toContain("acknowledgement");
    expect(preview.textContent).toContain("2 upgrades");
    const production = screen.getByTestId("deploys-upgrades-production");
    await waitFor(() => expect(production.textContent).toContain("Every brick in Production is on its latest version."));
    expect(within(production).queryByRole("button")).toBeNull();
    // No apply action on Deploys: applying stays in the deploy plan.
    expect(screen.queryByRole("button", { name: /apply|upgrade now/i })).toBeNull();

    const opened: OpenDeployDetail[] = [];
    const listener = (e: Event) => opened.push((e as CustomEvent<OpenDeployDetail>).detail);
    window.addEventListener(OPEN_DEPLOY_EVENT, listener);
    fireEvent.click(within(preview).getByTestId("deploys-upgrades-review-preview"));
    window.removeEventListener(OPEN_DEPLOY_EVENT, listener);
    expect(opened).toEqual([{ project: "acme-saas", envName: "preview", section: "upgrades", returnFocus: expect.any(Function) }]);
    // Where the sheet sends focus when it closes: the Review that opened it, while it is there.
    expect(opened[0]!.returnFocus!()).toBe(screen.getByTestId("deploys-upgrades-review-preview"));
  });

  it("review fix 1: once a deploy applies every upgrade and Review goes, focus goes to that environment's Upgrades", async () => {
    signIn("owner");
    renderPage();
    await ready();
    const review = await screen.findByTestId("deploys-upgrades-review-preview");
    const opened: OpenDeployDetail[] = [];
    const listener = (e: Event) => opened.push((e as CustomEvent<OpenDeployDetail>).detail);
    window.addEventListener(OPEN_DEPLOY_EVENT, listener);
    review.focus();
    fireEvent.click(review);
    window.removeEventListener(OPEN_DEPLOY_EVENT, listener);
    // The deploy applied every upgrade: the list loads again without them.
    answer("/api/projects/acme-saas/environments/preview/upgrades", { ...PRODUCTION_UPGRADES, envName: "preview" });
    await client.invalidateQueries({ queryKey: ["p", "acme-saas", "upgrades"] });
    await waitFor(() => expect(screen.queryByTestId("deploys-upgrades-review-preview")).toBeNull());
    const heading = document.getElementById("deploys-upgrades-preview-heading");
    // Review had focus (the sheet gave it back) and went: focus is on Preview's Upgrades, not the body.
    await waitFor(() => expect(document.activeElement).toBe(heading));
    // A sheet still open then sends focus there when it closes.
    expect(opened[0]!.returnFocus!()).toBe(heading);
  });

  it("shows a viewer the list with no Review, and the reason", async () => {
    signIn("viewer");
    renderPage();
    await ready();
    const preview = screen.getByTestId("deploys-upgrades-preview");
    await within(preview).findByTestId("deploys-upgrade-preview-audit-trail");
    expect(screen.queryByTestId("deploys-upgrades-review-preview")).toBeNull();
    expect(within(screen.getByTestId("deploys-upgrades")).queryByRole("button")).toBeNull();
    expect(screen.getByTestId("deploys-upgrades-read-only").textContent).toBe("Viewers can't deploy. Ask an owner, admin or builder.");
  });

  it("asks nothing for an environment with no deploy, and says why there is nothing to upgrade", async () => {
    answer("/api/projects/acme-saas/environments", {
      project: "acme-saas",
      orgId: "org_1",
      activeToken: null,
      environments: [env("production", null), env("preview", 9)],
      sandbox: null,
    });
    signIn("owner");
    renderPage();
    await ready();
    expect(screen.getByTestId("deploys-upgrades-production").textContent).toContain("Nothing is deployed to Production yet");
    await within(screen.getByTestId("deploys-upgrades-preview")).findByTestId("deploys-upgrade-preview-audit-trail");
    expect(requested).not.toContain("/api/projects/acme-saas/environments/production/upgrades");
  });

  it("says a failed check in a sentence with Try again, and no bare code", async () => {
    answer("/api/projects/acme-saas/environments/production/upgrades", { error: { code: "DEPLOYED_LOCK_UNREADABLE", message: "lock" } }, 422);
    signIn("owner");
    renderPage();
    await ready();
    const production = screen.getByTestId("deploys-upgrades-production");
    await waitFor(() => expect(production.textContent).toContain("Couldn't check Production for upgrades."));
    expect(production.textContent).not.toContain("DEPLOYED_LOCK_UNREADABLE");
    expect(within(production).getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("opened at section=upgrades, focuses the section once and drops the param with a replace", async () => {
    signIn("owner", { deploysSection: "upgrades" });
    renderPage();
    await ready();
    await waitFor(() => expect(document.activeElement?.id).toBe("deploys-upgrades-heading"));
    expect(useStudioStore.getState().view.deploysSection).toBe("");
    expect(navigations.at(-1)).toEqual({ href: "/p/acme-saas/deploys", replace: true });
  });
});

describe("the Deploys section param and its opener (story 11.23)", () => {
  it("parses section=upgrades, mirrors it into the view and writes it back; anything else is dropped", () => {
    expect(deploysSearchSchema.parse({ section: "upgrades" })).toEqual({ section: "upgrades" });
    expect(deploysSearchSchema.parse({ section: "history" }).section).toBeUndefined();
    expect(viewFromSearch("deploys", { section: "upgrades" }, DEFAULT_VIEW).deploysSection).toBe("upgrades");
    expect(viewFromSearch("deploys", {}, { ...DEFAULT_VIEW, deploysSection: "upgrades" }).deploysSection).toBe("");
    const state = {
      activeOrgId: "org_1",
      orgs: [],
      activeProjectId: "acme-saas",
      activeNav: "deploys" as const,
      selection: null,
      activeWorkflowId: null,
      runHistoryDrawerOpen: false,
      activeProposalId: null,
      requestedProposalId: null,
      view: { ...DEFAULT_VIEW, deploysSection: "upgrades" as const, environment: "production" as const },
    };
    expect(hrefForState(state)).toBe("/p/acme-saas/deploys?section=upgrades&env=production");
    // Only Deploys writes it.
    expect(hrefForState({ ...state, activeNav: "monitor" })).not.toContain("section=");
  });

  it("openDeploysUpgrades opens Deploys at its Upgrades in one push, from any page and any role", () => {
    signIn("viewer");
    useStudioStore.setState({ activeNav: "bricks" });
    openDeploysUpgrades();
    expect(useStudioStore.getState().activeNav).toBe("deploys");
    expect(navigations).toEqual([{ href: "/p/acme-saas/deploys?section=upgrades", replace: false }]);
  });

  it("review fix 3: already on Deploys, it replaces the entry instead of pushing one", () => {
    signIn("owner");
    openDeploysUpgrades();
    expect(useStudioStore.getState().view.deploysSection).toBe("upgrades");
    expect(navigations).toEqual([{ href: "/p/acme-saas/deploys?section=upgrades", replace: true }]);
  });

  it("review fix 2: a leave the guard holds sets nothing; a cancelled one leaves no section for a later visit", () => {
    signIn("owner");
    useStudioStore.setState({ activeNav: "bricks" });
    let proceed: (() => void) | null = null;
    let allow = false;
    useStudioStore.getState().setLeaveGuard((next) => {
      if (allow) return false;
      proceed = next;
      return true;
    });
    openDeploysUpgrades();
    expect(useStudioStore.getState().activeNav).toBe("bricks");
    expect(useStudioStore.getState().view.deploysSection).toBe("");
    expect(navigations).toEqual([]);
    // Cancelled: a plain visit to Deploys later opens at the top.
    allow = true;
    useStudioStore.getState().setActiveNav("deploys");
    expect(useStudioStore.getState().view.deploysSection).toBe("");
    expect(navigations.at(-1)).toEqual({ href: "/p/acme-saas/deploys", replace: false });
    // Confirmed instead (from the page with edits): the guard goes on, and Deploys opens at its Upgrades.
    useStudioStore.setState({ activeNav: "bricks" });
    allow = false;
    openDeploysUpgrades();
    allow = true;
    proceed!();
    expect(useStudioStore.getState().activeNav).toBe("deploys");
    expect(useStudioStore.getState().view.deploysSection).toBe("upgrades");
    expect(navigations.at(-1)).toEqual({ href: "/p/acme-saas/deploys?section=upgrades", replace: false });
    useStudioStore.getState().setLeaveGuard(null);
  });
});
