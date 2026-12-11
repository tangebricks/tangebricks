import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioApp } from "../src/App.tsx";
import { useStudioStore } from "../src/store.ts";
import { DEFAULT_CATALOG, PRESET_BLUEPRINTS, computeStudioValidationIssues } from "../src/types.ts";
import type { BlueprintState } from "../src/types.ts";
import { openMenu } from "./top-bar-helpers.ts";

const sampleBlueprint: BlueprintState = {
  ...PRESET_BLUEPRINTS["b2b-workspace-app"]!,
  workflows: [
    {
      id: "wf-onboarding",
      name: "Workspace Onboarding Flow",
      trigger: { kind: "webhook", path: "/webhooks/onboarding" },
      nodes: [
        { id: "n-trigger", type: "trigger.manual", label: "Onboarding Trigger", data: {} },
        { id: "n-notify", type: "in-app-notifications.send", label: "Send Welcome Alert", data: { channel: "inbox" } },
      ],
      edges: [{ id: "e1", source: "n-trigger", target: "n-notify" }],
    },
  ],
};

describe("Story 2.2: Clean-room apps/studio-web scaffold, login flow, and 3-panel Studio shell", () => {
  beforeEach(() => {
    // jsdom has no scrolling; cmdk scrolls the active option into view.
    Element.prototype.scrollIntoView = function scrollIntoView() {};
    useStudioStore.getState().resetStore();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("1. renders the Better Auth login/signup screen when unauthenticated and transitions to the 3-panel Studio shell on sign-in (AC 1, AC 2, AC 3)", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/auth/sign-in/email")) {
        return new Response(
          JSON.stringify({
            user: { id: "usr_asha", email: "asha@example.com", name: "Asha Founder" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/orgs")) {
        return new Response(
          JSON.stringify({
            orgs: [{ id: "org_acme", slug: "acme", name: "Acme Labs", role: "owner" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/projects")) {
        return new Response(
          JSON.stringify({
            projects: [
              {
                project: "b2b-workspace-app",
                orgId: "org_acme",
                revision: 3,
                semanticHash: "abc123",
                updatedAt: "2026-10-28T00:00:00.000Z",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    render(<StudioApp />);

    expect(screen.getByTestId("auth-screen")).toBeDefined();
    expect(screen.getByText("Sign in to Tangebricks Studio")).toBeDefined();

    fireEvent.change(screen.getByLabelText("Email address"), {
      target: { value: "asha@example.com" },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "CorrectHorseBatteryStaple1!" },
    });
    fireEvent.click(screen.getByTestId("auth-submit-button"));

    await waitFor(() => {
      expect(screen.getByTestId("studio-shell")).toBeDefined();
    });

    expect(fetchSpy).toHaveBeenCalled();
    // Story 7.7: the role is in the account menu, beside the org; nothing is live yet.
    expect(screen.getByTestId("env-chip").textContent).toContain("Preview · Not deployed");
    // Story 7.9: saved and connected, the chip says nothing more and there is no offline banner.
    expect(screen.getByTestId("env-chip").getAttribute("data-sync")).toBe("saved");
    expect(screen.queryByTestId("offline-banner")).toBeNull();
    await openMenu("account-menu-trigger");
    expect(screen.getByTestId("account-org-org_acme").textContent).toContain("Owner");
  });

  it("2. shows the role in each org (Owner, Admin, Builder, Viewer) and enforces Viewer read-only banner and disabled create/mutate actions (AC 3, AC 4, AC 6)", async () => {
    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "viewer@example.com", name: "Meera Viewer" },
      orgs: [
        { id: "org_owner", slug: "owner-org", name: "Owner Org", role: "owner" },
        { id: "org_admin", slug: "admin-org", name: "Admin Org", role: "admin" },
        { id: "org_builder", slug: "builder-org", name: "Builder Org", role: "builder" },
        { id: "org_viewer", slug: "viewer-org", name: "Viewer Org", role: "viewer" },
      ],
      activeOrgId: "org_owner",
      projectState: sampleBlueprint,
    });

    render(<StudioApp />);
    const user = userEvent.setup();

    // Story 7.7: the account menu switches org and says the role in each; the current org is checked.
    const switchOrg = async (orgId: string, role: string) => {
      await openMenu("account-menu-trigger");
      const option = screen.getByTestId(`account-org-${orgId}`);
      expect(option.textContent).toContain(role);
      await user.click(option);
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      await openMenu("account-menu-trigger");
      expect(screen.getByTestId(`account-org-${orgId}`).getAttribute("aria-checked")).toBe("true");
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    };

    await openMenu("account-menu-trigger");
    expect(screen.getByTestId("account-org-org_owner").getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("account-org-org_owner").textContent).toContain("Owner");
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("viewer-readonly-banner")).toBeNull();
    await openMenu("project-switcher");
    expect(screen.getByTestId("new-project-button").getAttribute("aria-disabled")).toBeNull();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    await switchOrg("org_admin", "Admin");
    await switchOrg("org_builder", "Builder");
    await switchOrg("org_viewer", "Viewer");

    const banner = screen.getByTestId("viewer-readonly-banner");
    // Story 7.10: the banner gives the role helper's reason.
    expect(banner.textContent).toContain("Viewers can't change this project. Ask an owner, admin or builder.");

    // A viewer: Deploy and New project are disabled, each saying why.
    const deploy = screen.getByTestId("deploy-button");
    expect(deploy.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(deploy.getAttribute("aria-describedby") ?? "")?.textContent).toBe("Viewers can't deploy. Ask an owner, admin or builder.");
    const menu = await openMenu("project-switcher");
    const newProject = within(menu).getByTestId("new-project-button");
    expect(newProject.getAttribute("aria-disabled")).toBe("true");
    expect(newProject.textContent).toContain("Viewers can't create projects. Ask an owner, admin or builder.");
  });

  it("3. switches Main Area views as the page changes, inside the same shell (AC 4, AC 6)", () => {
    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
      orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
      activeOrgId: "org_1",
      projectState: sampleBlueprint,
      revisions: [
        {
          revision: 1,
          parentRevision: 0,
          author: { type: "agent", id: "tok_1", client: "claude-desktop" },
          summary: "Enable core bricks and projects entity",
          semanticHash: "hash1",
          createdAt: "2026-10-28T00:00:00.000Z",
        },
      ],
    });

    render(<StudioApp />);

    expect(screen.getByTestId("view-overview")).toBeDefined();

    act(() => useStudioStore.getState().setActiveNav("bricks"));
    expect(screen.getByTestId("view-bricks")).toBeDefined();

    act(() => useStudioStore.getState().setActiveNav("data"));
    expect(screen.getByTestId("view-data")).toBeDefined();

    act(() => useStudioStore.getState().setActiveNav("workflows"));
    expect(screen.getByTestId("view-workflows")).toBeDefined();

    // History is a routed page (story 8.7, src/pages/history); story 13.1 removed the legacy History view the
    // store-driven shell fell back to, so the main area stays empty here rather than showing the old design.
    act(() => useStudioStore.getState().setActiveNav("history"));
    expect(screen.queryByTestId("view-history")).toBeNull();
    expect(screen.getByTestId("main-area").childElementCount).toBe(0);

    act(() => useStudioStore.getState().setActiveNav("overview"));
    expect(screen.getByTestId("studio-topbar")).toBeDefined();
    // The sidebar needs the router (story 7.13); the unit tests render the shell without one.
    expect(screen.queryByTestId("studio-sidebar")).toBeNull();
  });

  describe("3b. the issues drawer says nothing to fix only after its checks ran on this project's data (story 11.21)", () => {
    const user = { id: "usr_1", email: "asha@example.com", name: "Asha" };
    const orgs = [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" as const }];
    // A blueprint the checks find nothing in, with a ready readiness: pinned, so the clean claim is always asserted.
    const ready = { ready: true, needs: [] };
    const clean: BlueprintState = { ...sampleBlueprint, project: "clean-app", bricks: [], entities: [], workflows: [], secretRefs: [] };
    const drawerText = () => screen.getByTestId("studio-issues-drawer").textContent ?? "";
    const status = () => screen.queryByTestId("issues-drawer-status")?.textContent;

    /** Answers the secrets list as given (others 404), and never settles it when `secrets` is "hang". */
    function stubSecrets(secrets: "ok" | "fail" | "hang") {
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes("/secrets")) {
          if (secrets === "hang") return new Promise<Response>(() => {});
          return secrets === "ok"
            ? new Response(JSON.stringify({ secrets: [] }), { status: 200, headers: { "content-type": "application/json" } })
            : new Response(JSON.stringify({ error: { code: "INTERNAL", message: "boom" } }), { status: 500, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({ error: { code: "NOT_FOUND", message: "no" } }), { status: 404, headers: { "content-type": "application/json" } });
      });
    }

    function open(project: Partial<{ projectState: BlueprintState; activeProjectId: string }>) {
      useStudioStore.getState().resetStore({ user, orgs, activeOrgId: "org_1", issuesDrawerOpen: true, currentRevision: 4, readiness: ready, ...project });
      render(<StudioApp />);
    }

    it("the pinned blueprint has no issues", () => {
      expect(computeStudioValidationIssues(clean, DEFAULT_CATALOG, [], ready)).toEqual([]);
    });

    it("before the project loads: no count and no clean claim", () => {
      stubSecrets("ok");
      open({ activeProjectId: "clean-app" });
      expect(screen.getByTestId("issues-drawer-title").textContent).toBe("Blueprint validation");
      expect(status()).toBe("The project is still loading; its checks run once it has loaded.");
      expect(drawerText()).not.toMatch(/✓|nothing to fix/);
    });

    it("another project's blueprint still in the store is not reported as this one's", () => {
      stubSecrets("ok");
      open({ projectState: clean, activeProjectId: "next-app" });
      expect(screen.getByTestId("issues-drawer-title").textContent).toBe("Blueprint validation");
      expect(status()).toBe("The project is still loading; its checks run once it has loaded.");
      expect(drawerText()).not.toContain("nothing to fix");
    });

    it("while the secrets load: the secret checks are still running, no clean claim", () => {
      stubSecrets("hang");
      open({ projectState: clean, activeProjectId: "clean-app" });
      expect(screen.getByTestId("issues-drawer-title").textContent).toBe("Blueprint validation: 0 issues");
      expect(status()).toBe("The secret checks are still running.");
      expect(drawerText()).not.toContain("nothing to fix");
    });

    it("when the secrets failed: says the secret checks could not run, no clean claim", async () => {
      stubSecrets("fail");
      open({ projectState: clean, activeProjectId: "clean-app" });
      await waitFor(() => expect(status()).toBe("The secrets could not be loaded, so the secret checks could not run."));
      expect(drawerText()).not.toContain("nothing to fix");
    });

    it("with the project and its secrets loaded: nothing to fix in this revision, with no check mark", async () => {
      stubSecrets("ok");
      open({ projectState: clean, activeProjectId: "clean-app" });
      await waitFor(() => expect(status()).toBe("Studio's checks found nothing to fix in revision r4."));
      expect(screen.getByTestId("issues-drawer-title").textContent).toBe("Blueprint validation: 0 issues");
      expect(drawerText()).not.toContain("✓");
    });
  });

  it("4. renders no part of the legacy shell: no Inspector rail, page tools strip or legacy History view (story 13.1)", () => {
    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
      orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
      activeOrgId: "org_1",
      projectState: sampleBlueprint,
      revisions: [
        {
          revision: 2,
          parentRevision: 1,
          author: { type: "agent", id: "tok_1", client: "claude-desktop" },
          summary: "Added onboarding workflow",
          semanticHash: "hash2",
          createdAt: "2026-10-28T00:05:00.000Z",
        },
      ],
    });

    render(<StudioApp />);

    // Story 13.1: no legacy shell part renders: no Inspector rail (open or collapsed), no page tools strip, no legacy
    // History view; the shell ground is the black surface-0.
    for (const id of ["right-dock", "right-dock-collapsed", "right-dock-inspector-panel", "same-object-conflict-card", "legacy-page-toolbar"]) {
      expect(screen.queryByTestId(id), id).toBeNull();
    }
    expect(screen.getByTestId("studio-shell").className).toContain("bg-surface-0");
  });

  it("5. opens Ctrl/Cmd+K Command Palette, searches across pages, bricks, tables, workflows and steps, and navigates + opens Inspector on selection (AC 5, AC 6)", async () => {
    useStudioStore.getState().resetStore({
      user: { id: "usr_1", email: "asha@example.com", name: "Asha" },
      orgs: [{ id: "org_1", slug: "acme", name: "Acme", role: "owner" }],
      activeOrgId: "org_1",
      projectState: sampleBlueprint,
      revisions: [
        {
          revision: 4,
          parentRevision: 3,
          author: { type: "human", id: "usr_1" },
          summary: "Configure credit-wallet",
          semanticHash: "hash4",
          createdAt: "2026-10-28T00:10:00.000Z",
        },
      ],
    });

    render(<StudioApp />);

    // Story 7.7: Ctrl+K opens the command palette (7.6), fed with the store's pages, bricks, tables, workflows and steps
    const user = userEvent.setup();
    await user.keyboard("{Control>}k{/Control}");
    const palette = () => screen.findByRole("dialog", { name: "Command palette" });
    const searchInput = within(await palette()).getByRole("combobox");
    await user.type(searchInput, "projects");
    const entityResult = await screen.findByRole("option", { name: /^projects/ });
    expect(within(await palette()).getByRole("group", { name: "Data tables" })).toBeTruthy();
    await user.click(entityResult);

    // Command palette closes, activeNav switches to "data", and Inspector opens entity "projects"
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Command palette" })).toBeNull());
    expect(screen.getByTestId("view-data")).toBeDefined();
    // Story 10.12: the table opens on the Data page itself (the dock's legacy entity inspector is gone).
    expect(useStudioStore.getState().selection).toEqual({ kind: "entity", id: "projects" });
    expect(screen.getByTestId("entity-list-item-projects").getAttribute("aria-selected")).toBe("true");
    expect(within(screen.getByTestId("data-detail")).getByRole("heading", { name: "projects" })).toBeDefined();

    // Reopen it from the top bar's search and open a workflow step with Enter
    await user.click(screen.getByTestId("topbar-search"));
    const searchInput2 = within(await palette()).getByRole("combobox");
    await user.type(searchInput2, "Send Welcome Alert");
    await screen.findByRole("option", { name: /Send Welcome Alert/ });
    await user.keyboard("{Enter}");

    await waitFor(() => expect(screen.getByTestId("view-workflows")).toBeDefined());
    // Story 9.3: the step opens in the Workflows page's own inspector.
    await waitFor(() => expect(document.querySelector("[data-slot=inspector] h2")?.textContent).toBe("Send Welcome Alert"));
  });
});
