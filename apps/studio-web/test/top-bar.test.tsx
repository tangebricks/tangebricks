// Story 7.7: the top bar. It holds exactly the brand, the project switcher, the environment chip, search, Deploy and the
// account menu. The chip says the URL's environment, its live revision and how many changes are not live there; its menu
// lists the environments and every signal the old bar showed as a badge, each with a calm line when there is nothing to
// report. Picking an environment puts `?env=` in the URL (Preview drops it). Disabled actions say why.
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectDeployEnvironmentRecord, StudioSandboxSummaryPayload } from "../src/api.ts";
import { StudioShell } from "../src/components/StudioShell.tsx";
import { DEFAULT_VIEW, hrefForState, registerStudioNavigator, viewFromSearch } from "../src/navigation.ts";
import type { StudioNavigationState } from "../src/navigation.ts";
import { EnvironmentChip, changesNotLive, hasDrift, summarizeEnvironment } from "../src/shell/environment-chip.tsx";
import type { EnvironmentChipProps } from "../src/shell/environment-chip.tsx";
import { LEGACY_PAGE_TOOLBAR_ITEMS, LegacyPageToolbar } from "../src/shell/legacy-page-toolbar.tsx";
import { paletteGroups, rememberRecent, withRecent } from "../src/shell/palette-groups.ts";
import { CommandPalette } from "../src/ui/command-palette.tsx";
import { useStudioStore } from "../src/store.ts";
import { PRESET_BLUEPRINTS } from "../src/types.ts";
import { openEnvironmentMenu, openMenu } from "./top-bar-helpers.ts";

type Env = Pick<ProjectDeployEnvironmentRecord, "envName" | "deployedRev" | "driftReport">;

const SANDBOX: StudioSandboxSummaryPayload = {
  sandboxId: "sbx_1",
  projectId: "acme-saas",
  orgId: "org_a",
  status: "active",
  previewUrl: "https://acme.sandbox.projectx.dev",
  buildHash: "f".repeat(64),
  codeHash: "c",
  graphHash: "g",
  revision: 11,
  createdAt: "2026-12-01T00:00:00.000Z",
  expiresAt: "2026-12-08T00:00:00.000Z",
  remainingDays: 5,
  dailyRequestCount: 120,
  dailyRequestLimit: 1000,
  d1RowCount: 40,
  d1RowLimit: 5000,
};

function chip(props: Partial<EnvironmentChipProps> = {}) {
  const handlers = {
    onSelect: vi.fn(),
    onOpenUpgrades: vi.fn(),
    onOpenDrift: vi.fn(),
    onOpenHistory: vi.fn(),
    onToggleIssues: vi.fn(),
    onMoveToByoc: vi.fn(),
  };
  render(
    <EnvironmentChip
      selected="preview"
      environments={[]}
      sandbox={null}
      upgrade={null}
      currentRevision={12}
      ready
      issueCount={0}
      issuesOpen={false}
      {...handlers}
      {...props}
    />,
  );
  return handlers;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("the environment chip's words", () => {
  it("says the live revision and how many changes are not live yet, Up to date, or Not deployed", () => {
    const envs: Env[] = [
      { envName: "preview", deployedRev: 9 },
      { envName: "production", deployedRev: 12 },
    ];
    expect(summarizeEnvironment("preview", envs, null, 12)).toEqual({ liveRevision: 9, changes: "3 changes not live yet", status: "warn" });
    expect(summarizeEnvironment("production", envs, null, 12)).toEqual({ liveRevision: 12, changes: "Up to date", status: "ok" });
    expect(summarizeEnvironment("preview", [{ envName: "preview", deployedRev: null }], null, 12)).toEqual({
      liveRevision: null,
      changes: "Not deployed",
      status: "neutral",
    });
    expect(summarizeEnvironment("sandbox", envs, SANDBOX, 12).changes).toBe("1 change not live yet");
    expect(summarizeEnvironment("sandbox", envs, { ...SANDBOX, status: "expired" }, 12).changes).toBe("Not deployed");
    // the sandbox summary may come without a revision: story 13.4, the chip says it doesn't know rather than r1
    const unnumbered = { ...SANDBOX, revision: undefined as unknown as number };
    expect(summarizeEnvironment("sandbox", envs, unnumbered, 12)).toEqual({ liveRevision: null, changes: "Revision unknown", status: "neutral" });
    // story 8.11: studio-api's summary names it deployedRev (and sends no revision); the chip reads that
    expect(summarizeEnvironment("sandbox", envs, { ...unnumbered, deployedRev: 7 }, 12)).toMatchObject({ liveRevision: 7, changes: "5 changes not live yet" });
    expect(changesNotLive(0)).toBe("Up to date");
  });

  it("renders them on one line: Preview · r9 · 3 changes not live yet", () => {
    chip({ environments: [{ envName: "preview", deployedRev: 9 }] });
    const trigger = screen.getByTestId("env-chip");
    expect(trigger.textContent).toBe("Environment: Preview · r9 · 3 changes not live yet");
    expect(trigger.getAttribute("data-current-revision")).toBe("r12");
    cleanup();
    chip({ environments: [{ envName: "preview", deployedRev: 12 }] });
    expect(screen.getByTestId("env-chip").textContent).toContain("Preview · r12 · Up to date");
    cleanup();
    chip({ selected: "production" });
    expect(screen.getByTestId("env-chip").textContent).toContain("Production · Not deployed");
  });

  it("reads drift as the old badge did: out of sync, or behind the current revision", () => {
    expect(hasDrift([{ envName: "preview", deployedRev: 12 }], 12)).toBe(false);
    expect(hasDrift([{ envName: "preview", deployedRev: 11 }], 12)).toBe(true);
    expect(hasDrift([{ envName: "preview", deployedRev: null }], 12)).toBe(false);
    expect(hasDrift([{ envName: "production", deployedRev: 12, driftReport: { inSync: false } as Env["driftReport"] }], 12)).toBe(true);
  });
});

describe("the environment chip's menu", () => {
  it("lists the three environments with their state, then sandbox, upgrades, drift, revision and readiness", async () => {
    chip({
      environments: [
        { envName: "preview", deployedRev: 9 },
        { envName: "production", deployedRev: 12 },
      ],
      sandbox: SANDBOX,
      upgrade: { label: "Upgrade available (major)", title: "audit-trail 1.3.1 → 2.0.0 (major)", major: true, kind: "major" },
      ready: false,
      issueCount: 3,
    });
    const menu = await openEnvironmentMenu();
    const groups = within(menu)
      .getAllByRole("group")
      .map((g) => g.getAttribute("aria-labelledby"))
      .map((id) => document.getElementById(id ?? "")?.textContent);
    expect(groups).toEqual(["Environment", "Sandbox", "Upgrades", "Drift", "Revision", "Readiness"]);
    const options = within(menu).getAllByRole("menuitemradio");
    expect(options.map((o) => o.textContent)).toEqual([
      "PreviewLive at r9, 3 changes not live yet",
      "ProductionLive at r12, up to date",
      "SandboxRunning r11, expires in 5 days",
    ]);
    expect(options[0]!.getAttribute("aria-checked")).toBe("true");
    expect(within(menu).getByTestId("env-menu-sandbox").textContent).toContain("https://acme.sandbox.projectx.dev");
    expect(within(menu).getByTestId("env-menu-sandbox").getAttribute("data-sandbox-build-hash")).toBe("f".repeat(64));
    expect(within(menu).getByTestId("env-menu-sandbox-usage").textContent).toContain("120/1000 requests");
    expect(within(menu).getByTestId("move-to-byoc-button").textContent).toContain("Move to my Cloudflare account");
    expect(within(menu).getByTestId("env-menu-upgrades").textContent).toContain("Needs acknowledgement before it deploys: audit-trail 1.3.1 → 2.0.0 (major)");
    expect(within(menu).getByTestId("env-menu-drift").textContent).toContain("Drift found");
    expect(within(menu).getByTestId("env-menu-revision").textContent).toContain("Current revision r12");
    expect(within(menu).getByTestId("env-menu-readiness").textContent).toContain("3 issues");
  });

  it("shows a calm line for a signal with nothing to report, never hides it", async () => {
    chip({ environments: [{ envName: "preview", deployedRev: 12 }] });
    const menu = await openEnvironmentMenu();
    expect(within(menu).getByTestId("env-menu-sandbox").textContent).toContain("No sandbox running");
    expect(within(menu).getByTestId("env-menu-upgrades").textContent).toContain("No upgrades available");
    expect(within(menu).getByTestId("env-menu-drift").textContent).toContain("No drift");
    expect(within(menu).getByTestId("env-menu-readiness").textContent).toContain("Ready");
    expect(within(menu).queryByTestId("move-to-byoc-button")).toBeNull();
  });

  it("reaches every section from the keyboard and runs each action", async () => {
    const user = userEvent.setup();
    const handlers = chip({
      environments: [{ envName: "preview", deployedRev: 11 }],
      sandbox: SANDBOX,
      upgrade: { label: "Upgrade available (patch)", title: "audit-trail 1.3.0 → 1.3.1 (patch)", major: false, kind: "patch" },
    });
    const trigger = screen.getByTestId("env-chip");
    trigger.focus();
    await user.keyboard("{Enter}");
    const menu = await screen.findByRole("menu");
    const reached = new Set<string>();
    for (let i = 0; i < 12; i++) {
      const id = (document.activeElement as HTMLElement | null)?.getAttribute("data-testid");
      if (id) reached.add(id);
      await user.keyboard("{ArrowDown}");
    }
    for (const id of [
      "environment-option-preview",
      "environment-option-production",
      "environment-option-sandbox",
      "env-menu-sandbox",
      "move-to-byoc-button",
      "env-menu-upgrades",
      "env-menu-drift",
      "env-menu-revision",
      "env-menu-readiness",
    ]) {
      expect(reached.has(id), id).toBe(true);
    }
    expect(menu).toBeTruthy();
    await user.keyboard("{Escape}");

    for (const [id, handler] of [
      ["env-menu-upgrades", handlers.onOpenUpgrades],
      ["env-menu-drift", handlers.onOpenDrift],
      ["env-menu-revision", handlers.onOpenHistory],
      ["env-menu-readiness", handlers.onToggleIssues],
      ["move-to-byoc-button", handlers.onMoveToByoc],
    ] as const) {
      await openEnvironmentMenu();
      await user.click(screen.getByTestId(id));
      expect(handler, id).toHaveBeenCalledOnce();
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    }
    await openEnvironmentMenu();
    await user.click(screen.getByTestId("environment-option-production"));
    expect(handlers.onSelect).toHaveBeenCalledWith("production");
  });

  it("a viewer cannot move the sandbox, and the item says why", async () => {
    const handlers = chip({ sandbox: SANDBOX, promoteDisabledReason: "Viewers can't move the sandbox" });
    const menu = await openEnvironmentMenu();
    const promote = within(menu).getByTestId("move-to-byoc-button");
    expect(promote.getAttribute("aria-disabled")).toBe("true");
    expect(promote.textContent).toContain("Viewers can't move the sandbox");
    await userEvent.setup().click(promote);
    expect(handlers.onMoveToByoc).not.toHaveBeenCalled();
  });

  it("story 11.23: the Upgrades line opens the Deploys list for any role (its Review asks for deploy there)", async () => {
    const handlers = chip({
      upgrade: { label: "Upgrade available (major)", title: "audit-trail 1.3.1 → 2.0.0 (major)", major: true, kind: "major" },
    });
    const menu = await openEnvironmentMenu();
    const item = within(menu).getByTestId("env-menu-upgrades");
    expect(item.getAttribute("aria-disabled")).not.toBe("true");
    await userEvent.setup().click(item);
    expect(handlers.onOpenUpgrades).toHaveBeenCalledTimes(1);
  });
});

describe("?env= in the URL (AD-2)", () => {
  const state = (patch: Partial<StudioNavigationState>): StudioNavigationState => ({
    activeOrgId: "org_a",
    orgs: [{ id: "org_a", slug: "a", name: "A", role: "owner" }],
    activeProjectId: "acme-saas",
    activeNav: "overview",
    selection: null,
    activeWorkflowId: null,
    runHistoryDrawerOpen: false,
    activeProposalId: null,
    requestedProposalId: null,
    view: DEFAULT_VIEW,
    ...patch,
  });

  it("Production and Sandbox are in every project page's URL; Preview, the default, is omitted", () => {
    expect(hrefForState(state({ view: { ...DEFAULT_VIEW, environment: "production" } }))).toBe("/p/acme-saas/overview?env=production");
    expect(hrefForState(state({ activeNav: "bricks", view: { ...DEFAULT_VIEW, environment: "sandbox" } }))).toBe("/p/acme-saas/bricks?env=sandbox");
    expect(hrefForState(state({ view: { ...DEFAULT_VIEW, environment: "preview" } }))).toBe("/p/acme-saas/overview");
    // The data page's browser shows the page's environment: one value, Sandbox included.
    expect(hrefForState(state({ activeNav: "data", view: { ...DEFAULT_VIEW, environment: "production" } }))).toBe("/p/acme-saas/data?env=production");
    expect(hrefForState(state({ activeNav: "data", view: { ...DEFAULT_VIEW, environment: "sandbox" } }))).toBe("/p/acme-saas/data?env=sandbox");
  });

  it("every page reads ?env= into the view", () => {
    expect(viewFromSearch("overview", { env: "production" }, DEFAULT_VIEW).environment).toBe("production");
    expect(viewFromSearch("history", { env: "sandbox" }, DEFAULT_VIEW).environment).toBe("sandbox");
    expect(viewFromSearch("bricks", {}, { ...DEFAULT_VIEW, environment: "production" }).environment).toBe("preview");
    const data = viewFromSearch("data", { env: "production" }, DEFAULT_VIEW);
    expect(data.environment).toBe("production");
    expect(viewFromSearch("data", { env: "sandbox" }, DEFAULT_VIEW).environment).toBe("sandbox");
  });
});

describe("the top bar in the shell", () => {
  let unregister: () => void = () => undefined;
  const hrefs: string[] = [];

  beforeEach(() => {
    hrefs.length = 0;
    unregister = registerStudioNavigator((href) => hrefs.push(href));
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 404 }));
    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
      orgs: [
        { id: "org_a", slug: "a", name: "Acme", role: "owner" },
        { id: "org_v", slug: "v", name: "Viewers", role: "viewer" },
      ],
      activeOrgId: "org_a",
      projects: [
        { project: "acme-saas", orgId: "org_a", revision: 2, semanticHash: "h", updatedAt: "2026-12-04T00:00:00.000Z" },
        { project: "beta-app", orgId: "org_a", revision: 1, semanticHash: "h", updatedAt: "2026-12-04T00:00:00.000Z" },
      ],
      activeProjectId: "acme-saas",
      currentRevision: 2,
      projectState: { ...PRESET_BLUEPRINTS["b2b-workspace-app"]!, project: "acme-saas" },
    });
  });
  afterEach(() => unregister());

  it("holds exactly the brand, project switcher, environment chip, search, Deploy and account menu", () => {
    render(<StudioShell />);
    const bar = screen.getByTestId("studio-topbar");
    expect(within(bar).getByTestId("topbar-brand").textContent).toBe("tangebricks");
    const controls = [...bar.querySelectorAll("button, a[href], input, select")].map((el) => el.getAttribute("data-testid"));
    expect(controls).toEqual(["project-switcher", "env-chip", "topbar-search", "deploy-button", "account-menu-trigger"]);
    expect(screen.getByTestId("legacy-page-toolbar")).toBeTruthy();
    // Story 7.9: sync status left the strip for the environment chip.
    expect(LEGACY_PAGE_TOOLBAR_ITEMS).toEqual(["undo", "redo", "follow-ai", "presence"]);
    for (const id of ["undo-button", "redo-button", "follow-ai-toggle", "presence-indicator"]) {
      expect(within(screen.getByTestId("legacy-page-toolbar")).getByTestId(id)).toBeTruthy();
    }
    expect(screen.queryByTestId("sync-status-chip")).toBeNull();
  });

  it("picking Production puts ?env=production in the URL; Preview takes it out", async () => {
    const user = userEvent.setup();
    render(<StudioShell />);
    await openEnvironmentMenu();
    await user.click(screen.getByTestId("environment-option-production"));
    expect(hrefs.at(-1)).toBe("/p/acme-saas/overview?env=production");
    await openEnvironmentMenu();
    await user.click(screen.getByTestId("environment-option-preview"));
    expect(hrefs.at(-1)).toBe("/p/acme-saas/overview");
  });

  it("the project switcher lists the org's projects with the current one checked, and navigates to another", async () => {
    const user = userEvent.setup();
    render(<StudioShell />);
    const menu = await openMenu("project-switcher");
    expect(within(menu).getByTestId("project-switcher-item-acme-saas").getAttribute("aria-checked")).toBe("true");
    expect(within(menu).getByTestId("project-switcher-item-beta-app").getAttribute("aria-checked")).toBe("false");
    await user.click(within(menu).getByTestId("project-switcher-item-beta-app"));
    expect(hrefs.at(-1)).toBe("/p/beta-app/overview");
  });

  it("a viewer's Deploy and New project are disabled and say why", async () => {
    useStudioStore.setState({ activeOrgId: "org_v" });
    render(<StudioShell />);
    const deploy = screen.getByTestId("deploy-button");
    expect(deploy.getAttribute("aria-disabled")).toBe("true");
    const reason = document.getElementById((deploy.getAttribute("aria-describedby") ?? "").split(" ").at(-1) ?? "");
    expect(reason?.textContent).toBe("Viewers can't deploy. Ask an owner, admin or builder.");
    const menu = await openMenu("project-switcher");
    expect(within(menu).getByTestId("new-project-button").getAttribute("aria-disabled")).toBe("true");
    expect(within(menu).getByTestId("new-project-button").textContent).toContain("Viewers can't create projects. Ask an owner, admin or builder.");
  });

  it("Deploy waits for the project to load, and says so", () => {
    useStudioStore.setState({ projectState: null });
    render(<StudioShell />);
    const deploy = screen.getByTestId("deploy-button");
    expect(deploy.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByText("The project is still loading")).toBeTruthy();
  });
});

describe("the command palette's items (story 7.7 review)", () => {
  const revisions = [
    { revision: 1, parentRevision: null, author: { type: "human" as const, id: "alice" }, summary: "Enable bricks", semanticHash: "a", createdAt: "" },
    {
      revision: 2,
      parentRevision: 1,
      author: { type: "agent" as const, id: "claude-1", client: "Claude Desktop" },
      summary: null,
      semanticHash: "b",
      createdAt: "",
    },
  ];

  it("has the old palette's Revisions group (opens History on the revision) and its Toggle Outline View action", () => {
    const select = vi.fn();
    const toggleOutline = vi.fn();
    const groups = paletteGroups({ projectState: null, catalog: {}, revisions, openPage: vi.fn(), select, toggleOutline });
    const revs = groups.find((g) => g.heading === "Revisions")!;
    expect(revs.items.map((i) => [i.label, i.hint])).toEqual([
      ["Revision #2", "Blueprint update (agent:Claude Desktop)"],
      ["Revision #1", "Enable bricks (human:alice)"],
    ]);
    revs.items[1]!.onSelect();
    expect(select).toHaveBeenCalledWith({ kind: "revision", id: "1" }, "history");
    const action = groups.find((g) => g.heading === "Actions")!.items[0]!;
    expect([action.label, action.shortcut]).toEqual(["Toggle Outline View", "Alt+O"]);
    action.onSelect();
    expect(toggleOutline).toHaveBeenCalledOnce();
  });

  it("keeps what was opened through it as recent items, most recent first, without repeats", () => {
    const groups = paletteGroups({ projectState: null, catalog: {}, revisions, openPage: vi.fn(), select: vi.fn(), toggleOutline: vi.fn() });
    let ids: string[] = [];
    const remember = (id: string) => (ids = rememberRecent(ids, id));
    let palette = withRecent(groups, ids, remember);
    expect(palette.recent).toEqual([]);
    palette.groups
      .find((g) => g.heading === "Pages")!
      .items.find((i) => i.id === "page:data")!
      .onSelect();
    palette.groups.find((g) => g.heading === "Revisions")!.items[0]!.onSelect();
    palette.groups
      .find((g) => g.heading === "Pages")!
      .items.find((i) => i.id === "page:data")!
      .onSelect();
    palette = withRecent(groups, ids, remember);
    expect(palette.recent.map((i) => i.id)).toEqual(["page:data", "revision:2"]);
    // an item that no longer exists drops out
    expect(withRecent([], ids, remember).recent).toEqual([]);
  });

  it("the empty palette in the shell shows the recent items", async () => {
    Element.prototype.scrollIntoView = function scrollIntoView() {};
    const user = userEvent.setup();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 404 }));
    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
      orgs: [{ id: "org_a", slug: "a", name: "Acme", role: "owner" }],
      activeOrgId: "org_a",
      projects: [{ project: "acme-saas", orgId: "org_a", revision: 2, semanticHash: "h", updatedAt: "2026-12-04T00:00:00.000Z" }],
      activeProjectId: "acme-saas",
      currentRevision: 2,
      projectState: { ...PRESET_BLUEPRINTS["b2b-workspace-app"]!, project: "acme-saas" },
    });
    const unregister = registerStudioNavigator(() => undefined);
    try {
      render(<StudioShell />);
      await user.click(screen.getByTestId("topbar-search"));
      let dialog = await screen.findByRole("dialog", { name: "Command palette" });
      expect(within(dialog).getByText("Type to search pages, bricks, tables and actions.")).toBeTruthy();
      await user.type(within(dialog).getByRole("combobox"), "History");
      await user.keyboard("{Enter}");
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Command palette" })).toBeNull());
      await user.click(screen.getByTestId("topbar-search"));
      dialog = await screen.findByRole("dialog", { name: "Command palette" });
      expect(within(dialog).getByText("Recent")).toBeTruthy();
      expect(within(dialog).getByRole("option", { name: /History/ })).toBeTruthy();
    } finally {
      unregister();
    }
  });
});

describe("Ctrl+K and the legacy modals (story 7.7 review)", () => {
  it("does not open the palette while an aria-modal dialog is open", async () => {
    Element.prototype.scrollIntoView = function scrollIntoView() {};
    const user = userEvent.setup();
    const { rerender } = render(
      <>
        <div role="dialog" aria-modal="true" aria-label="Deploy plan" />
        <CommandPalette recent={[]} groups={[]} />
      </>,
    );
    await user.keyboard("{Control>}k{/Control}");
    expect(screen.queryByRole("dialog", { name: "Command palette" })).toBeNull();
    rerender(<CommandPalette recent={[]} groups={[]} />);
    await user.keyboard("{Control>}k{/Control}");
    expect(await screen.findByRole("dialog", { name: "Command palette" })).toBeTruthy();
  });
});

describe("undo and redo say which step (story 7.7 review)", () => {
  it("shows Undo: <summary> (Ctrl+Z) and Redo: <summary> (Ctrl+Shift+Z) in their tooltips", async () => {
    const user = userEvent.setup();
    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
      orgs: [{ id: "org_a", slug: "a", name: "Acme", role: "owner" }],
      activeOrgId: "org_a",
      currentRevision: 3,
      undoStack: [{ ops: [], inverseOps: [], summary: "Rename the pick step", revision: 3 }],
      redoStack: [{ ops: [], inverseOps: [], summary: "Add invoices", revision: 4 }],
    });
    render(<LegacyPageToolbar />);
    await user.hover(screen.getByTestId("undo-button"));
    expect(await screen.findByText("Undo: Rename the pick step (Ctrl+Z)", {}, { timeout: 2_000 })).toBeTruthy();
    await user.unhover(screen.getByTestId("undo-button"));
    await user.hover(screen.getByTestId("redo-button"));
    expect(await screen.findByText("Redo: Add invoices (Ctrl+Shift+Z)", {}, { timeout: 2_000 })).toBeTruthy();
  });
});
