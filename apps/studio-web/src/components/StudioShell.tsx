import { QueryClientContext } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import type { UseNavigateResult } from "@tanstack/react-router";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { StudioApiError, createOrgProject, deployProjectToSandbox, describeUpgradeIndicator, fetchEnvironmentUpgrades, promoteSandboxToByoc } from "../api.ts";
import type { EnvironmentUpgradesPayload, ProjectDeployEnvironmentRecord, StudioSandboxSummaryPayload } from "../api.ts";
import { AccountMenu } from "../shell/account-menu.tsx";
import type { AccountMenuProps } from "../shell/account-menu.tsx";
import { InviteDialog } from "../shell/invite-dialog.tsx";
import { INVITE_COPY } from "../copy/settings.ts";
import { describeError } from "../copy/errors.ts";
import { useAnswerInvite, useMyInvites } from "../data/members.ts";
import { EnvironmentChip } from "../shell/environment-chip.tsx";
import { LegacyPageToolbar } from "../shell/legacy-page-toolbar.tsx";
import { OfflineBanner } from "../shell/offline-banner.tsx";
import { paletteGroups, rememberRecent, withRecent } from "../shell/palette-groups.ts";
import { ProjectSwitcher } from "../shell/project-switcher.tsx";
import { CompareStrip } from "../shell/compare-strip.tsx";
import { ProposalPreviewStrip } from "../shell/proposal-preview-strip.tsx";
import { inboxCount } from "../shell/sidebar-items.ts";
import { RememberSidebarPlaces, rememberedPlace, useRememberedPlacesVersion } from "../shell/sidebar-memory.ts";
import { Sidebar, useSidebarCollapsed } from "../shell/sidebar.tsx";
import { signOutEverywhere } from "../shell/sign-out.ts";
import { TopBar } from "../shell/top-bar.tsx";
import { LockIcon, PlusIcon } from "@phosphor-icons/react";
import { readinessCopy, subjectOfIssue } from "../copy/readiness.ts";
import { useApprovalClock, useApprovals } from "../data/approvals.ts";
import { openConnectCloudflare } from "../data/cloudflare-account.ts";
import { useProposalList } from "../data/proposals.ts";
import { focusInboxList } from "../notifications/arrivals.ts";
import { InboxNotifications } from "../notifications/inbox-notifications.tsx";
import { usePushRefresh } from "../notifications/push-control.tsx";
import { activeRoleOf, can, useCan } from "../data/permissions.ts";
import { getActiveOrg, useStudioStore } from "../store.ts";
import { computeStudioValidationIssues, formatRoleLabel, projectLabel } from "../types.ts";
import type { StudioNavTab } from "../types.ts";
import { CommandPalette } from "../ui/command-palette.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { Toaster, toast } from "../ui/toast.tsx";
import { useProjectLoad } from "../useProjectLoad.ts";
import { openDeploysUpgrades } from "../shell/open-upgrades.ts";
import { promotedBuildClaim, promotedByocFacts, sandboxDestroyedWord } from "../shell/promoted-byoc.ts";
import { SecretsCheckState, issuesDrawerFacts, projectCheckState } from "../shell/issues-drawer-facts.tsx";
import type { CheckState } from "../shell/issues-drawer-facts.tsx";
import type { PromotedByocFacts } from "../shell/promoted-byoc.ts";
import { useOpenDeployListener } from "../shell/open-deploy.ts";
import { ENVIRONMENTS_UPDATED_EVENT, fetchEnvironments } from "../data/environments.ts";
import { DeployPlanSheet } from "../pages/deploys/plan-sheet.tsx";
import type { SheetEnvironment } from "../pages/deploys/plan-sheet.tsx";
import { navigateToTarget } from "../shell/navigate-target.ts";
import { HistoryAndLedgerView } from "./HistoryAndLedgerView.tsx";
import { RightDock } from "./RightDock.tsx";
import { BricksPage } from "../pages/bricks/index.tsx";
import { ConnectionsPage } from "../pages/connections/index.tsx";
import { DataPage } from "../pages/data/index.tsx";
import { DeploysPage } from "../pages/deploys/index.tsx";
import { MonitorPage } from "../pages/monitor/index.tsx";
import { ConnectedAppsPage } from "../pages/connected/index.tsx";
import { ProjectsPage } from "../pages/projects/index.tsx";
import { AgentsPage } from "../pages/agents/index.tsx";
import { SettingsPage } from "../pages/settings/index.tsx";
import { LazyWorkflowsPage } from "../pages/workflows/lazy-page.tsx";

/** The pages the sidebar remembers a place on. */
const SIDEBAR_PAGES: StudioNavTab[] = [
  "overview",
  "bricks",
  "data",
  "workflows",
  "inbox",
  "history",
  "deploys",
  "monitor",
  "agents",
  "connections",
  "settings",
  "connected",
];

/** How many readiness needs the environment chip lists in plain words; the issues list holds the rest. */
const ENV_CHIP_NEEDS = 3;

export interface StudioShellProps {
  /**
   * The page the route renders (story 7.8). Without it (the unit tests, the no-project landing) the shell renders the
   * page the store's `activeNav` names.
   */
  children?: ReactNode;
}

/** One page of the legacy shell, as a route renders it into the shell's main area (story 7.8). */
export function StudioPageView({ nav }: { nav: StudioNavTab }) {
  switch (nav) {
    case "connected":
      // Story 11.19: the Connected apps page (src/pages/connected); its route renders it too.
      return <ConnectedAppsPage />;
    case "projects":
      // Story 11.18: the org's project list (src/pages/projects); its route renders it too.
      return <ProjectsPage />;
    case "bricks":
    case "data":
    case "overview":
    case "history":
    case "inbox":
    case "workflows":
    case "deploys":
    case "connections":
    case "monitor":
    case "agents":
    case "settings":
      // Story 8.1: the Inbox is a new page (src/pages/inbox), which its route renders itself; so is History (story 8.7,
      // src/pages/history), Overview (story 8.8, src/pages/overview), Workflows (story 9.1, src/pages/workflows),
      // Bricks (story 10.1, src/pages/bricks), Data (story 10.7, src/pages/data), Deploys (story 11.1, src/pages/deploys),
      // Monitor (story 11.6, src/pages/monitor), Connections (story 11.10, src/pages/connections), Agents (story 11.13,
      // src/pages/agents) and Settings (story 11.16, src/pages/settings).
      return null;
  }
}

/**
 * Story 11.16: the account menu of someone signed in, with their open invites; one opens in a dialog to accept or
 * decline. Rendered only with a user, so signing out leaves no invites query behind.
 */
function SignedInAccountMenu(props: Omit<AccountMenuProps, "invites" | "onOpenInvite">) {
  const myInvites = useMyInvites(true);
  const answerInvite = useAnswerInvite();
  const [openInviteId, setOpenInviteId] = useState<string | null>(null);
  // Story 11.16 review: the invite changed to another role while open; the dialog stays, showing the new role.
  const [changedInviteId, setChangedInviteId] = useState<string | null>(null);
  const openInvite = myInvites.data?.find((invite) => invite.id === openInviteId) ?? null;
  const openOrClose = (inviteId: string | null) => {
    setChangedInviteId(null);
    setOpenInviteId(inviteId);
  };
  const answer = (choice: "accept" | "decline") => {
    if (!openInvite) return;
    answerInvite.mutate(
      { inviteId: openInvite.id, orgId: openInvite.orgId, role: openInvite.role, answer: choice },
      {
        onSuccess: (joinOrg) => {
          openOrClose(null);
          void toast(choice === "accept" ? INVITE_COPY.joined(openInvite.orgName) : INVITE_COPY.declined(openInvite.orgName));
          joinOrg?.();
        },
        onError: (error) => {
          if (error instanceof StudioApiError && error.code === "INVITE_CHANGED") {
            // The invites query refetches on settle; the dialog then shows the new role and a note.
            setChangedInviteId(openInvite.id);
            return;
          }
          openOrClose(null);
          void toast(describeError(error).text, { tone: "error" });
        },
      },
    );
  };
  return (
    <>
      <AccountMenu {...props} invites={myInvites.data ?? []} onOpenInvite={openOrClose} />
      {openInvite ? (
        <InviteDialog
          orgName={openInvite.orgName}
          role={openInvite.role}
          invitedByName={openInvite.invitedByName}
          answering={answerInvite.isPending ? (answerInvite.variables?.answer ?? null) : null}
          onAnswer={answer}
          onClose={() => openOrClose(null)}
          changed={changedInviteId === openInvite.id}
        />
      ) : null}
    </>
  );
}

export function StudioShell({ children }: StudioShellProps = {}) {
  const user = useStudioStore((s) => s.user);
  const orgs = useStudioStore((s) => s.orgs);
  const activeOrgId = useStudioStore((s) => s.activeOrgId);
  const projects = useStudioStore((s) => s.projects);
  const activeProjectId = useStudioStore((s) => s.activeProjectId);
  const currentRevision = useStudioStore((s) => s.currentRevision);
  const syncStatus = useStudioStore((s) => s.syncStatus);
  const projectState = useStudioStore((s) => s.projectState);
  const readiness = useStudioStore((s) => s.readiness);
  const catalog = useStudioStore((s) => s.catalog);
  const secrets = useStudioStore((s) => s.secrets);
  const activeNav = useStudioStore((s) => s.activeNav);
  const liveAnnouncement = useStudioStore((s) => s.liveAnnouncement);
  const issuesDrawerOpen = useStudioStore((s) => s.issuesDrawerOpen);
  const commandPaletteOpen = useStudioStore((s) => s.commandPaletteOpen);
  const environment = useStudioStore((s) => s.view.environment);
  // Story 8.6: the sidebar count and the notifications read the proposals hook, which `inbox` frames refresh (AD-7, AD-8).
  const proposalsQuery = useProposalList(activeProjectId);
  const proposals = useMemo(() => proposalsQuery.data ?? [], [proposalsQuery.data]);
  // Story 8.3: the approvals hook (refreshed by inbox frames). Story 8.5: only the pending requests (the listing the
  // Inbox's pending view shares); the count drops a request the moment it expires, and says so when the listing failed.
  const approvalsQuery = useApprovals(activeProjectId, "pending");
  const approvals = useMemo(() => approvalsQuery.data ?? [], [approvalsQuery.data]);
  const approvalsNow = useApprovalClock(approvals);
  const activeProposalId = useStudioStore((s) => s.activeProposalId);
  const returnToInbox = useStudioStore((s) => s.returnToInbox);
  const exitProposalReview = useStudioStore((s) => s.exitProposalReview);
  // Story 9.9 review: a compare is read-only on every page; off the canvas this strip says so, with Exit compare.
  const compare = useStudioStore((s) => s.canvasVisualDiff);
  const clearCanvasVisualDiff = useStudioStore((s) => s.clearCanvasVisualDiff);
  // Story 8.13: the preview strip's element, which the Inbox pop-ups measure to sit under it.
  const [previewStrip, setPreviewStrip] = useState<HTMLElement | null>(null);

  const selectOrg = useStudioStore((s) => s.selectOrg);
  const selectProject = useStudioStore((s) => s.selectProject);
  const setProjects = useStudioStore((s) => s.setProjects);
  const setProjectData = useStudioStore((s) => s.setProjectData);
  const setActiveNav = useStudioStore((s) => s.setActiveNav);
  const setCommandPaletteOpen = useStudioStore((s) => s.setCommandPaletteOpen);
  const setView = useStudioStore((s) => s.setView);
  const selectItem = useStudioStore((s) => s.selectItem);
  const revisions = useStudioStore((s) => s.revisions);
  const toggleIssuesDrawer = useStudioStore((s) => s.toggleIssuesDrawer);
  const setIssuesDrawerOpen = useStudioStore((s) => s.setIssuesDrawerOpen);
  const jumpToValidationIssue = useStudioStore((s) => s.jumpToValidationIssue);
  const undoLastBatch = useStudioStore((s) => s.undoLastBatch);
  const redoLastBatch = useStudioStore((s) => s.redoLastBatch);
  const backendMapOutlineMode = useStudioStore((s) => s.backendMapOutlineMode);
  const setBackendMapOutlineMode = useStudioStore((s) => s.setBackendMapOutlineMode);
  const workflowOutlineMode = useStudioStore((s) => s.workflowOutlineMode);
  const setWorkflowOutlineMode = useStudioStore((s) => s.setWorkflowOutlineMode);
  const setLiveAnnouncement = useStudioStore((s) => s.setLiveAnnouncement);
  const setPrefersReducedMotion = useStudioStore((s) => s.setPrefersReducedMotion);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mql = window.matchMedia("(prefers-reduced-motion: reduce)");
    setPrefersReducedMotion(mql.matches);
    const onChange = (e: MediaQueryListEvent) => {
      setPrefersReducedMotion(e.matches);
    };
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", onChange);
      return () => mql.removeEventListener("change", onChange);
    }
    return undefined;
  }, [setPrefersReducedMotion]);

  const [newProjectSlug, setNewProjectSlug] = useState("");
  const [creatingProject, setCreatingProject] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [topBarEnvironments, setTopBarEnvironments] = useState<ProjectDeployEnvironmentRecord[]>([]);
  const [topBarSandbox, setTopBarSandbox] = useState<StudioSandboxSummaryPayload | null>(null);
  // Story 6.1: brick upgrades available for the live environment (production, else preview).
  const [topBarUpgrades, setTopBarUpgrades] = useState<EnvironmentUpgradesPayload | null>(null);
  // Story 11.3: the deploy plan sheet. `id` gives each opening a fresh sheet (its plan loads again, its deploy state starts
  // empty); closing keeps the environment, so the sheet closes in place. Story 11.4: `section` opens it at its Upgrades
  // (story 11.23: from Deploys' Review, which says where focus goes back when the sheet closes).
  const [deploySheet, setDeploySheet] = useState<{
    open: boolean;
    env: SheetEnvironment;
    id: number;
    section?: "upgrades";
    returnFocus?: () => HTMLElement | null;
  }>({
    open: false,
    env: "preview",
    id: 0,
  });
  // Story 7.7: the environment chip; a dialog opened from its menu returns focus here.
  const envChipRef = useRef<HTMLButtonElement>(null);
  const [zeroCredModalOpen, setZeroCredModalOpen] = useState(false);
  const [moveToByocModalOpen, setMoveToByocModalOpen] = useState(false);
  const [deployingSandbox, setDeployingSandbox] = useState(false);
  const [promotingToByoc, setPromotingToByoc] = useState(false);
  const [byocTokenInput, setByocTokenInput] = useState("");
  const [byocAccountIdInput, setByocAccountIdInput] = useState("");
  const [byocAccountNameInput, setByocAccountNameInput] = useState("");
  const [promotedByocResult, setPromotedByocResult] = useState<PromotedByocFacts | null>(null);

  const activeOrg = getActiveOrg({ orgs, activeOrgId });
  // Story 12.6: keeps this device's push subscription fresh for the org (only if push was turned on here).
  usePushRefresh(user ? (activeOrg?.id ?? null) : null);
  // AD-13: every gate here comes from the role helper.
  const editGate = useCan("edit_blueprint");
  const deployGate = useCan("deploy");
  const createProjectGate = useCan("create_project");
  const byocGate = useCan("move_sandbox_to_byoc");
  const connectGate = useCan("manage_connections");
  const approveGate = useCan("approve_requests");

  const orgProjects = projects.filter((p) => !activeOrg || p.orgId === activeOrg.id);
  const displayProjectName = projectState?.project ?? activeProjectId ?? orgProjects[0]?.project ?? "unselected-project";
  // Story 11.17: the switcher shows each project's display name (plain text), else its slug.
  // Story 11.17: the account menu's Members opens Settings on Members, whichever section was last shown.
  const openMembers = () => {
    setView({ settingsSection: "members" });
    setActiveNav("settings");
  };
  const projectNames = Object.fromEntries(orgProjects.map((p) => [p.project, projectLabel(p)]));
  const queryClient = useContext(QueryClientContext) ?? null;

  useEffect(() => {
    if (!displayProjectName || displayProjectName === "unselected-project" || typeof fetch !== "function") {
      return;
    }
    let cancelled = false;
    const refreshEnvs = () => {
      // Story 8.8 review fix 7: through the shared environments cache, so Overview and the top bar make one request.
      void fetchEnvironments(queryClient, displayProjectName, activeOrg?.id)
        .then((res) => {
          if (!cancelled) {
            setTopBarEnvironments(res.environments ?? []);
            setTopBarSandbox(res.sandbox ?? null);
          }
          const envs = res.environments ?? [];
          const live =
            envs.find((e) => e.envName === "production" && e.deployedRev !== null && e.deployedRev !== undefined) ??
            envs.find((e) => e.envName === "preview" && e.deployedRev !== null && e.deployedRev !== undefined);
          if (!live) {
            if (!cancelled) setTopBarUpgrades(null);
            return;
          }
          return fetchEnvironmentUpgrades(displayProjectName, live.envName, activeOrg?.id).then((upgrades) => {
            if (!cancelled) setTopBarUpgrades(upgrades);
          });
        })
        .catch(() => {
          // Ignore in unit tests without mocked /environments endpoint
        });
    };
    refreshEnvs();
    const onEnvUpdated = () => refreshEnvs();
    window.addEventListener("studio:environments-updated", onEnvUpdated);
    return () => {
      cancelled = true;
      window.removeEventListener("studio:environments-updated", onEnvUpdated);
    };
  }, [displayProjectName, activeOrg?.id, currentRevision, queryClient]);

  // Story 7.13: the sidebar links through the router. The unit tests render the shell without one, and get no sidebar.
  const router = useRouter({ warn: false }) as ReturnType<typeof useRouter> | null;
  const sidebarCollapsed = useSidebarCollapsed();
  const pendingInboxCount = inboxCount(proposals, approvals, approvalsNow);
  // The last place visited on each page of this project, in this tab (sidebar-memory.ts).
  useRememberedPlacesVersion();
  const sidebarOrg = activeOrg?.id ?? activeOrgId ?? "";
  const sidebarPlaces = Object.fromEntries(SIDEBAR_PAGES.map((page) => [page, rememberedPlace(activeProjectId, sidebarOrg, page)]));

  const projectLoad = useProjectLoad(displayProjectName);
  // A routed page whose project could not be loaded says so, with a retry (story 7.1's frame did; 7.8 keeps it).
  const projectLoadFailed = children !== undefined && projectLoad.status === "error" && projectState?.project !== activeProjectId;

  // Story 11.21: the issues drawer's checks, on the blueprint of the project shown now and on its secrets list (which
  // needs the app's query client; the unit tests that render the shell alone have none, so their secret checks wait).
  const projectCheck = projectCheckState({ activeProjectId, loadedProject: projectState?.project, loadStatus: projectLoad.status });
  const withSecretsCheck = (render: (secrets: CheckState) => ReactNode) =>
    queryClient ? <SecretsCheckState projectId={activeProjectId}>{render}</SecretsCheckState> : render("loading");
  const validationIssues = useMemo(() => computeStudioValidationIssues(projectState, catalog, secrets, readiness), [projectState, catalog, secrets, readiness]);
  const totalIssueCount = Math.max(readiness.needs.length, validationIssues.length);
  // Story 7.10 (AD-10): the environment chip lists the first needs in plain words, each jumping to its field.
  const chipNeeds = useMemo(
    () =>
      validationIssues.slice(0, ENV_CHIP_NEEDS).map((issue) => {
        // The menu has no Details, so an unknown code gets the fallback that does not point at one.
        const copy = readinessCopy(issue.code, subjectOfIssue(issue, projectState), { withDetails: false });
        return { sentence: copy.sentence, fix: copy.fix, onFix: () => jumpToValidationIssue(issue) };
      }),
    [validationIssues, jumpToValidationIssue, projectState],
  );
  const isFullyReady = readiness.ready && validationIssues.length === 0;
  const upgrade = describeUpgradeIndicator(topBarUpgrades);
  // The palette's items (story 7.7), and what was opened through it, most recent first: in memory only.
  const [recentPaletteIds, setRecentPaletteIds] = useState<string[]>([]);
  const palette = useMemo(
    () =>
      withRecent(
        paletteGroups({
          projectState,
          catalog,
          revisions,
          openPage: setActiveNav,
          select: (selection, nav) => selectItem(selection, nav),
          toggleOutline: () => {
            setActiveNav("workflows");
            setWorkflowOutlineMode(!workflowOutlineMode);
          },
        }),
        recentPaletteIds,
        (id) => setRecentPaletteIds((ids) => rememberRecent(ids, id)),
      ),
    [projectState, catalog, revisions, setActiveNav, selectItem, workflowOutlineMode, setWorkflowOutlineMode, recentPaletteIds],
  );

  // Story 7.14: Sign out ends the server session, then wipes every client trace (sign-out.ts) and the palette's recent
  // items, and replaces this page with /sign-in. When the server did not end it, the user is still signed in: a toast
  // says so, with Retry.
  const handleSignOut = useCallback(() => {
    void signOutEverywhere({
      queryClient,
      toSignIn: async () => {
        setRecentPaletteIds([]);
        if (!router) return false;
        await router.navigate({ to: "/sign-in", search: {}, replace: true });
        return true;
      },
      // One toast per failed request: a second click while it runs shares the request, not the toast.
      onFailed: () =>
        toast("Couldn't sign out", {
          description: "You're still signed in. Check your connection and try again.",
          tone: "error",
          undo: handleSignOut,
          undoLabel: "Retry",
        }),
    });
  }, [queryClient, router]);

  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      // Ctrl+K belongs to the command palette (story 7.6), which also keeps it from opening over a sheet or dialog.
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === "o") {
        e.preventDefault();
        if (activeNav === "overview") {
          const next = !backendMapOutlineMode;
          setBackendMapOutlineMode(next);
          setLiveAnnouncement(next ? "Backend Map Outline View enabled" : "Backend Map Outline View disabled");
        } else {
          const next = !workflowOutlineMode;
          setWorkflowOutlineMode(next);
          setLiveAnnouncement(next ? "Workflow Outline View enabled" : "Workflow Outline View disabled");
        }
        return;
      }
      const target = e.target as HTMLElement | null;
      const tagName = target?.tagName?.toLowerCase();
      const isEditable = tagName === "input" || tagName === "textarea" || tagName === "select" || Boolean(target?.isContentEditable);
      if (isEditable || !editGate.allowed) return;

      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) {
          void redoLastBatch();
        } else {
          void undoLastBatch();
        }
      } else if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "y") {
        e.preventDefault();
        void redoLastBatch();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeNav,
    backendMapOutlineMode,
    setBackendMapOutlineMode,
    workflowOutlineMode,
    setWorkflowOutlineMode,
    setLiveAnnouncement,
    editGate.allowed,
    undoLastBatch,
    redoLastBatch,
  ]);

  const handleCreateProject = async () => {
    if (!createProjectGate.allowed || !activeOrg) return;
    // `?newProject=<slug>` names the slug the button uses (story 7.8: read from the route, through the store).
    const urlNewProject = useStudioStore.getState().view.newProject.trim() || null;
    const canUseUrlSlug = Boolean(urlNewProject) && !orgProjects.some((p) => p.project === urlNewProject);
    let fallbackIndex = orgProjects.length + 1;
    while (orgProjects.some((p) => p.project === `project-${fallbackIndex}`)) {
      fallbackIndex += 1;
    }
    const slug = (newProjectSlug.trim() || (canUseUrlSlug ? urlNewProject! : `project-${fallbackIndex}`)).toLowerCase().replace(/[^a-z0-9-]/g, "-");
    setCreatingProject(true);
    setActionError(null);
    try {
      const created = await createOrgProject(activeOrg.id, slug);
      const nextSummary = {
        project: created.project,
        orgId: activeOrg.id,
        revision: created.revision,
        semanticHash: "initial",
        updatedAt: new Date().toISOString(),
      };
      setProjects([...projects, nextSummary], created.project);
      setProjectData({
        project: created.project,
        revision: created.revision,
        state: created.state,
        readiness: created.readiness,
      });
      setNewProjectSlug("");
      // The new project opens at its own URL; the slug hint has been used.
      if (canUseUrlSlug) setView({ newProject: "" }, { replace: true });
      selectProject(created.project);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to create project");
    } finally {
      setCreatingProject(false);
    }
  };

  // Story 11.3 (AD-13): every open site of the deploy plan sheet (the top bar, Overview's next action, the Deploys cards)
  // comes here, and the role is asked again before it opens. The sandbox needs no Cloudflare account of the user's.
  const openDeploySheet = (env: SheetEnvironment, section?: "upgrades", returnFocus?: () => HTMLElement | null) => {
    if (!can("deploy", activeRoleOf(useStudioStore.getState())).allowed) return;
    setDeploySheet((prev) => ({ open: true, env, id: prev.id + 1, ...(section ? { section } : {}), ...(returnFocus ? { returnFocus } : {}) }));
  };
  const closeDeploySheet = () => {
    setDeploySheet((prev) => ({ ...prev, open: false }));
    // As the legacy plan did (story 8.8 review fix 1): whatever the sheet did, the deploy-state hooks load again.
    window.dispatchEvent(new CustomEvent(ENVIRONMENTS_UPDATED_EVENT));
  };

  const openDeployPlan = (envName: SheetEnvironment = "preview", section?: "upgrades", returnFocus?: () => HTMLElement | null) => {
    if (!deployGate.allowed) return;
    if (envName === "sandbox") {
      openDeploySheet("sandbox");
      return;
    }
    void (async () => {
      try {
        const envData = await fetchEnvironments(queryClient, displayProjectName, activeOrg?.id);
        if (envData.activeToken) {
          openDeploySheet(envName, section, returnFocus);
          return;
        }
      } catch {
        // Story 11.22 (live): Studio couldn't read the environments just now (on Workers Free, one such read hit the CPU
        // limit). That is not "no Cloudflare account", so the sandbox-or-connect choice would mislead: the plan sheet
        // opens, and its own load shows the error and a retry.
        openDeploySheet(envName, section, returnFocus);
        return;
      }
      setZeroCredModalOpen(true);
    })();
  };

  // A sheet opened for one project never stays open on another.
  useEffect(() => {
    setDeploySheet((prev) => (prev.open ? { ...prev, open: false } : prev));
  }, [displayProjectName]);

  const handleDeploy = () => openDeployPlan();

  // Story 8.8: Overview's next action ("Try your app", "Deploy n changes") opens this same deploy entry point, on the
  // environment it names, for this project only.
  useOpenDeployListener(displayProjectName, (detail) => openDeployPlan(detail.envName, detail.section, detail.returnFocus));

  return (
    <div data-testid="studio-shell" className="min-h-screen bg-surface-base text-text-primary flex flex-col">
      {/* Story 7.7: the top bar spans the window. Story 7.13: under it, the sidebar beside the main area, with no minimum width. */}
      <TopBar
        projectSwitcher={
          <ProjectSwitcher
            projects={orgProjects.map((p) => p.project)}
            names={projectNames}
            current={displayProjectName}
            onSelect={selectProject}
            onNewProject={() => void handleCreateProject()}
            newProjectDisabledReason={createProjectGate.reason ?? (creatingProject ? "Creating the project" : undefined)}
          />
        }
        environment={
          <EnvironmentChip
            selected={environment}
            onSelect={(env) => setView({ environment: env })}
            environments={topBarEnvironments}
            sandbox={topBarSandbox}
            upgrade={upgrade ? { ...upgrade, kind: topBarUpgrades?.highest ?? "" } : null}
            currentRevision={currentRevision}
            syncStatus={syncStatus}
            ready={isFullyReady}
            issueCount={totalIssueCount}
            issuesOpen={issuesDrawerOpen}
            needs={chipNeeds}
            promoteDisabledReason={byocGate.reason ?? undefined}
            onOpenUpgrades={openDeploysUpgrades}
            onOpenDrift={() => setActiveNav("connections")}
            onOpenHistory={() => setActiveNav("history")}
            onToggleIssues={toggleIssuesDrawer}
            onMoveToByoc={() => byocGate.allowed && setMoveToByocModalOpen(true)}
            triggerRef={envChipRef}
          />
        }
        onOpenSearch={() => setCommandPaletteOpen(true)}
        onDeploy={handleDeploy}
        deployDisabledReason={deployGate.reason ?? (!projectState ? "The project is still loading" : undefined)}
        account={
          // Invites are server state: without a query client (some shell tests) the menu has none.
          user && queryClient ? (
            <SignedInAccountMenu
              userName={user.name || user.email || "you"}
              email={user.email ?? ""}
              orgs={orgs.map((org) => ({ id: org.id, name: org.name, role: formatRoleLabel(org.role) }))}
              activeOrgId={activeOrg?.id ?? null}
              onSwitchOrg={selectOrg}
              onSignOut={handleSignOut}
              onOpenMembers={openMembers}
            />
          ) : (
            <AccountMenu
              userName={user?.name || user?.email || "you"}
              email={user?.email ?? ""}
              orgs={orgs.map((org) => ({ id: org.id, name: org.name, role: formatRoleLabel(org.role) }))}
              activeOrgId={activeOrg?.id ?? null}
              onSwitchOrg={selectOrg}
              onSignOut={handleSignOut}
              onOpenMembers={openMembers}
            />
          )
        }
      />
      {/* Story 7.9: under the top bar, the offline banner while Studio cannot reach its server */}
      <OfflineBanner offline={syncStatus === "Offline"} />
      <div className="flex min-h-0 flex-1">
        {router ? <RememberSidebarPlaces /> : null}
        {router ? (
          <Sidebar
            context={{
              project: activeProjectId,
              org: sidebarOrg,
              env: environment === "preview" ? undefined : environment,
              reviewing: activeProposalId ?? undefined,
            }}
            shownPage={children !== undefined ? activeNav : null}
            inboxCount={pendingInboxCount}
            inboxCountUnknown={approvalsQuery.error !== null || proposalsQuery.isError}
            collapsed={sidebarCollapsed}
            places={sidebarPlaces}
          />
        ) : null}
        <div className="flex min-w-0 flex-1 flex-col">
          {/* Promoted BYOC Confirmation Banner (Story 9.3) */}
          {promotedByocResult && (
            <div
              role="status"
              data-testid="promoted-byoc-banner"
              className="px-4 py-2 bg-status-ok/8 border-b border-status-ok/40 text-text-primary type-caption flex items-center justify-between gap-4 flex-wrap"
            >
              <div className="flex items-center gap-3 flex-wrap">
                <span>
                  {/* Story 11.20: the build claim is the promote answer's; left out when the answer does not say. */}✓ Promoted Sandbox to your Cloudflare
                  account (BYOC preview)
                  {promotedBuildClaim(promotedByocResult) === "rebuilt" ? " — built again for your account" : null}
                  {promotedBuildClaim(promotedByocResult) === "reused" ? (
                    <>
                      {" "}
                      — 0 extra <code className="font-mono">assemble()</code> calls
                    </>
                  ) : null}
                </span>
                <span className="font-mono type-micro text-text-secondary">
                  sandboxBuildHash: <strong data-testid="promoted-sandbox-build-hash">{promotedByocResult.sandboxBuildHash}</strong>
                </span>
                <span className="font-mono type-micro text-text-secondary">
                  byocBuildHash: <strong data-testid="promoted-byoc-build-hash">{promotedByocResult.byocBuildHash}</strong>
                </span>
                <span className="font-mono type-micro text-text-secondary">
                  oldSandboxDestroyed: <strong data-testid="promoted-old-sandbox-destroyed">{sandboxDestroyedWord(promotedByocResult)}</strong>
                </span>
              </div>
              <button
                type="button"
                onClick={() => setPromotedByocResult(null)}
                className="px-2 py-0.5 rounded bg-surface-3 hover:bg-surface-4 text-text-primary type-micro"
              >
                Dismiss
              </button>
            </div>
          )}

          {/* Viewer Role Read-Only Banner */}
          {!editGate.allowed && (
            <div
              role="status"
              data-testid="viewer-readonly-banner"
              className="px-4 py-1.5 bg-status-warn/8 border-b border-status-warn/30 text-text-primary type-caption flex items-center justify-between"
            >
              <span className="flex items-center gap-1.5">
                <LockIcon size={14} aria-hidden="true" />
                {editGate.reason}
              </span>
              {activeOrg ? <span className="font-mono type-micro text-text-secondary">Role: {formatRoleLabel(activeOrg.role)}</span> : null}
            </div>
          )}

          {/* Story 8.5: a suggested change previewed on the canvas; it is accepted or rejected only in Inbox */}
          {activeProposalId ? <ProposalPreviewStrip ref={setPreviewStrip} onBack={returnToInbox} onExit={exitProposalReview} /> : null}
          {compare && !activeProposalId && activeNav !== "workflows" ? (
            <CompareStrip fromRev={compare.fromRev} toRev={compare.toRev} currentRevision={currentRevision} onExit={clearCanvasVisualDiff} />
          ) : null}

          {/* Action Error Alert Banner */}
          {actionError && (
            <div
              role="alert"
              data-testid="studio-error-banner"
              className="px-4 py-2 bg-status-danger/8 border-b border-status-danger/40 text-text-primary type-caption flex items-center justify-between"
            >
              <span>✕ {actionError}</span>
              <button
                type="button"
                onClick={() => setActionError(null)}
                className="px-2 py-0.5 rounded bg-surface-3 hover:bg-surface-4 text-text-primary type-micro"
              >
                Dismiss
              </button>
            </div>
          )}

          {/* Top Bar Issues Drawer. Story 11.21: it lists and counts only what the checks found on data loaded for this
              project, and says which check is still running or could not run. */}
          {issuesDrawerOpen &&
            withSecretsCheck((secrets) => {
              const drawer = issuesDrawerFacts({ project: projectCheck, secrets, issueCount: validationIssues.length, revision: currentRevision });
              return (
                <section
                  aria-label="Blueprint Validation Issues"
                  data-testid="studio-issues-drawer"
                  className="px-4 py-3 bg-surface-2 border-b border-border-2 max-h-inspector-min overflow-y-auto space-y-2"
                >
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <span data-testid="issues-drawer-title" className="type-label text-text-primary">
                        {drawer.title}
                      </span>
                      {drawer.listIssues && validationIssues.length > 0 ? (
                        <span className="type-micro text-text-muted">Click an issue to jump to the brick, entity, step or field it names</span>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      data-testid="close-issues-drawer"
                      onClick={() => setIssuesDrawerOpen(false)}
                      className="px-2 py-0.5 rounded bg-surface-3 hover:bg-surface-4 border border-border-2 type-micro text-text-secondary"
                    >
                      Close
                    </button>
                  </div>

                  {drawer.status ? (
                    <p data-testid="issues-drawer-status" className="p-2.5 rounded bg-surface-3 type-caption text-text-secondary">
                      {drawer.status}
                    </p>
                  ) : null}
                  {!drawer.listIssues || validationIssues.length === 0 ? null : (
                    <div className="space-y-1.5">
                      {validationIssues.map((issue, idx) => {
                        // AD-10: the issue as a plain sentence and its fix; the code and the raw message wait under Details.
                        const copy = readinessCopy(issue.code, subjectOfIssue(issue, projectState));
                        return (
                          <div key={issue.id} className="space-y-0.5">
                            <button
                              type="button"
                              data-testid={`issue-jump-item-${idx}`}
                              data-issue-target={issue.nodeId ?? issue.brickId ?? issue.entityName ?? issue.id}
                              onClick={() => jumpToValidationIssue(issue)}
                              className="w-full p-2.5 rounded bg-surface-1 hover:bg-surface-3 border border-border-2 text-left flex items-center justify-between gap-3 transition"
                            >
                              <div className="flex items-start gap-2.5 min-w-0">
                                <span className={`mt-0.5 font-bold type-caption ${issue.severity === "error" ? "text-status-danger" : "text-status-warn"}`}>
                                  {issue.severity === "error" ? "✕" : "⚠"}
                                </span>
                                <div className="min-w-0">
                                  <div className="flex items-center gap-2 flex-wrap">
                                    <span className="px-1.5 py-0.5 rounded bg-status-warn/8 text-status-warn font-mono type-micro uppercase">
                                      {issue.category}
                                    </span>
                                    {(issue.brickId || issue.nodeId || issue.entityName || issue.workflowId) && (
                                      <span
                                        data-testid={`issue-jump-target-${issue.nodeId ?? issue.brickId ?? issue.entityName ?? issue.workflowId}`}
                                        className="px-1.5 py-0.5 rounded bg-surface-3 border border-border-2 font-mono type-micro text-text-secondary"
                                      >
                                        {issue.nodeId
                                          ? `node:${issue.nodeId}`
                                          : issue.brickId
                                            ? `brick:${issue.brickId}`
                                            : issue.entityName
                                              ? `entity:${issue.entityName}`
                                              : `workflow:${issue.workflowId}`}
                                        {issue.fieldKey ? `.${issue.fieldKey}` : ""}
                                      </span>
                                    )}
                                  </div>
                                  <div className="type-caption text-text-primary mt-1">{copy.sentence}</div>
                                  {copy.fix && <div className="type-micro text-text-muted mt-0.5">{copy.fix}</div>}
                                </div>
                              </div>
                              <span className="shrink-0 px-2 py-1 rounded bg-surface-3 text-text-primary border border-border-2 type-micro font-semibold">
                                Jump to field →
                              </span>
                            </button>
                            <details data-testid={`issue-details-${idx}`} className="px-2.5 type-micro text-text-muted">
                              <summary className="cursor-pointer">Details</summary>
                              <code className="font-mono">
                                {issue.code}: {issue.message}
                                {issue.suggestedFix ? ` ${issue.suggestedFix}` : ""}
                              </code>
                            </details>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              );
            })}

          {/* The main area and the right dock */}
          <div className="flex-1 flex min-h-0">
            {/* Main Area, under the legacy page toolbar (story 7.7) */}
            <div className="flex-1 flex min-w-0 flex-col">
              <LegacyPageToolbar />
              <main data-testid="main-area" className="flex-1 bg-surface-canvas overflow-y-auto p-6">
                {projectLoadFailed ? (
                  <div role="alert" data-testid="project-load-error" className="space-y-2 text-sm text-text-primary">
                    <p>
                      Could not load <span className="font-mono">{activeProjectId}</span>.
                    </p>
                    <button type="button" data-testid="project-load-retry" onClick={projectLoad.retry} className="rounded px-3 py-1 underline">
                      Try again
                    </button>
                  </div>
                ) : children !== undefined ? (
                  children
                ) : activeNav === "overview" ? (
                  // Story 8.8: the routed Overview is src/pages/overview; the store-driven shell (no project yet, or
                  // the unit tests) shows only how to start one.
                  <div data-testid="view-overview" data-state="no-project" className="rounded-md elev-sunk">
                    <EmptyState
                      title="Pick a project to see where it stands."
                      body="Choose one in the project switcher at the top, or start a new one."
                      action={{
                        label: "New project",
                        icon: PlusIcon,
                        onClick: () => void handleCreateProject(),
                        ...(createProjectGate.reason ? { disabledReason: createProjectGate.reason } : {}),
                      }}
                    />
                  </div>
                ) : activeNav === "bricks" ? (
                  // Story 10.1: the Bricks page (src/pages/bricks), on the store's view.
                  <BricksPage />
                ) : activeNav === "data" ? (
                  // Story 10.7: the Data page (src/pages/data), on the store's selection and view.
                  <DataPage />
                ) : activeNav === "workflows" ? (
                  // Story 9.1: the Workflows page (src/pages/workflows), on the store's active workflow.
                  <LazyWorkflowsPage workflowId={null} />
                ) : activeNav === "deploys" ? (
                  // Story 11.1: the Deploys page (src/pages/deploys), on the store's environment.
                  <DeploysPage />
                ) : activeNav === "monitor" ? (
                  // Story 11.6: the Monitor page (src/pages/monitor), on the store's environment, window and tab.
                  <MonitorPage />
                ) : activeNav === "agents" ? (
                  // Story 11.13: the Agents page (src/pages/agents), on the store's filter.
                  <AgentsPage />
                ) : activeNav === "settings" ? (
                  // Story 11.16: the Settings page (src/pages/settings), on the store's section.
                  <SettingsPage />
                ) : activeNav === "connections" ? (
                  // Story 11.10: the Connections page (src/pages/connections).
                  <ConnectionsPage />
                ) : activeNav === "connected" ? (
                  // Story 11.19: the Connected apps page (src/pages/connected), on the store's app and window.
                  <ConnectedAppsPage />
                ) : activeNav === "projects" ? (
                  // Story 11.18: the org's project list (src/pages/projects).
                  <ProjectsPage />
                ) : (
                  <HistoryAndLedgerView />
                )}
              </main>
            </div>

            {/* Collapsible Right Dock. The Workflows page (story 9.3) and the Bricks page (story 10.4) have their own
                inspectors, so the dock stays off there; elsewhere it holds conflicts, workflows and revisions. */}
            {activeNav === "workflows" ||
            activeNav === "bricks" ||
            activeNav === "deploys" ||
            activeNav === "monitor" ||
            activeNav === "connections" ||
            activeNav === "agents" ||
            activeNav === "settings" ? null : (
              <RightDock />
            )}
          </div>
        </div>
      </div>

      {/* Screen-reader live sync announcer */}
      <div role="status" aria-live="polite" aria-atomic="true" data-testid="live-sync-announcer" className="sr-only">
        {liveAnnouncement}
      </div>
      <div role="status" aria-live="polite" aria-atomic="true" data-testid="studio-aria-live-region" className="sr-only">
        {liveAnnouncement}
      </div>

      {/* Ctrl/Cmd+K, or the top bar's search: the command palette (story 7.6), fed with the store's pages and objects */}
      <CommandPalette open={commandPaletteOpen} onOpenChange={setCommandPaletteOpen} recent={palette.recent} groups={palette.groups} />

      {/* Toasts for the results of the user's own actions (story 7.14: a sign-out that did not happen) */}
      <Toaster />

      {/* Story 8.6: in-tab notifications for new Inbox items (pop-ups, the live region, the browser notification) */}
      {router && activeProjectId ? (
        <InboxNotifications
          project={activeProjectId}
          orgId={activeOrg?.id ?? null}
          proposals={proposalsQuery.data}
          approvals={approvalsQuery.data}
          now={approvalsNow}
          userId={user?.id ?? null}
          onInboxPage={children !== undefined && activeNav === "inbox"}
          canApprove={approveGate.allowed}
          previewStrip={activeProposalId ? previewStrip : null}
          onReview={(itemId) => {
            void router
              .navigate({
                to: "/p/$project/inbox/$itemId",
                params: { project: activeProjectId, itemId },
                search: environment === "preview" ? {} : { env: environment },
              })
              .then(() => focusInboxList());
          }}
        />
      ) : null}

      {/* Story 11.3: the deploy plan sheet, from the top bar, Overview and the Deploys cards (its plan is server state, so
          it needs the app's query client; unit tests that render the shell alone have none). Mounted only while open, so a
          closed sheet holds no queries (sign-out's cache wipe stays empty); each opening is a fresh sheet anyway. */}
      {queryClient && deploySheet.open ? (
        <DeployPlanSheet
          key={deploySheet.id}
          open={deploySheet.open && deployGate.allowed}
          project={displayProjectName}
          orgId={activeOrg?.id ?? null}
          envName={deploySheet.env}
          {...(deploySheet.section ? { section: deploySheet.section } : {})}
          {...(deploySheet.returnFocus ? { returnFocus: deploySheet.returnFocus } : {})}
          onClose={closeDeploySheet}
          onFix={(target) => {
            closeDeploySheet();
            if (router) navigateToTarget(router.navigate as unknown as UseNavigateResult<string>, target);
          }}
        />
      ) : null}

      {/* Story 9.3: Zero-Credential Deploy Choice Modal */}
      {zeroCredModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Deploy Backend"
          data-testid="zero-credential-deploy-modal"
          className="fixed inset-0 z-50 scrim flex items-center justify-center p-4"
        >
          <div className="w-full max-w-xl rounded-md bg-surface-2 border border-border-2 elev-4 p-6 space-y-5">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="text-base font-bold text-text-primary">Deploy Your Backend</h2>
                <p className="text-xs text-text-secondary mt-1">
                  Try a live preview immediately with zero credentials, or connect your own Cloudflare account (BYOC).
                </p>
              </div>
              <button
                type="button"
                data-testid="close-zero-cred-modal"
                onClick={() => setZeroCredModalOpen(false)}
                className="px-2 py-1 rounded bg-surface-3 hover:bg-surface-4 border border-border-2 type-caption text-text-secondary"
              >
                ✕
              </button>
            </div>

            <div className="space-y-3">
              <button
                type="button"
                data-testid="deploy-instant-sandbox-button"
                disabled={deployingSandbox || !deployGate.allowed}
                title={deployGate.reason ?? undefined}
                onClick={() => {
                  void (async () => {
                    setDeployingSandbox(true);
                    setActionError(null);
                    try {
                      const res = await deployProjectToSandbox(displayProjectName, { orgId: activeOrg?.id });
                      setTopBarSandbox(res.sandbox);
                      setZeroCredModalOpen(false);
                      window.dispatchEvent(new CustomEvent("studio:environments-updated"));
                    } catch (err) {
                      setActionError(err instanceof Error ? err.message : "Failed to deploy instant sandbox preview");
                    } finally {
                      setDeployingSandbox(false);
                    }
                  })();
                }}
                className="w-full p-4 rounded-md platinum text-on-platinum font-bold text-left hover:opacity-90 disabled:opacity-50 transition space-y-1"
              >
                <div className="text-sm">
                  {deployingSandbox
                    ? "Provisioning Instant Sandbox Preview…"
                    : "Try in Instant Sandbox Preview (No Cloudflare account needed — free for 7 days)"}
                </div>
                <div className="text-xs font-normal opacity-90">
                  Provisions an isolated Workers for Platforms preview at <code className="font-mono">*.sandbox.projectx.dev</code> with D1 &amp; test-mode
                  integrations in seconds.
                </div>
              </button>

              <button
                type="button"
                data-testid="deploy-connect-byoc-button"
                disabled={!connectGate.allowed}
                title={connectGate.reason ?? undefined}
                onClick={() => {
                  setZeroCredModalOpen(false);
                  setActiveNav("connections");
                  setTimeout(() => {
                    openConnectCloudflare();
                  }, 50);
                }}
                className="w-full p-4 rounded-md bg-surface-1 hover:bg-surface-3 border border-border-2 text-left transition space-y-1"
              >
                <div className="text-sm font-bold text-text-primary">Connect my Cloudflare account (BYOC)</div>
                <div className="text-xs text-text-secondary">Deploy directly into your own Cloudflare Workers &amp; D1 account with zero platform lock-in.</div>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Story 9.3: One-Click "Move to my Cloudflare account" Promotion Modal */}
      {moveToByocModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Move to my Cloudflare account"
          data-testid="move-to-byoc-modal"
          className="fixed inset-0 z-50 scrim flex items-center justify-center p-4"
        >
          <div className="w-full max-w-xl rounded-md bg-surface-2 border border-border-2 elev-4 p-6 space-y-4">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="text-base font-bold text-text-primary">Move to my Cloudflare account (BYOC)</h2>
                <p className="text-xs text-text-secondary mt-1">
                  Promotes your exact verified Sandbox artifact (
                  <code className="font-mono text-text-primary">{topBarSandbox?.buildHash ?? "cached-build"}</code>) into your own Cloudflare account without
                  re-running <code className="font-mono">assemble()</code>, then tears down the temporary sandbox.
                </p>
              </div>
              <button
                type="button"
                data-testid="close-move-to-byoc-modal"
                onClick={() => setMoveToByocModalOpen(false)}
                className="px-2 py-1 rounded bg-surface-3 hover:bg-surface-4 border border-border-2 type-caption text-text-secondary"
              >
                ✕
              </button>
            </div>

            <div className="space-y-3 text-xs">
              <div>
                <label htmlFor="move-to-byoc-token-input" className="block font-semibold text-text-secondary mb-1">
                  Cloudflare API Token (Workers Scripts:Edit, D1:Edit, Queues:Edit)
                </label>
                <input
                  id="move-to-byoc-token-input"
                  data-testid="move-to-byoc-token-input"
                  type="password"
                  value={byocTokenInput}
                  onChange={(e) => setByocTokenInput(e.target.value)}
                  placeholder="cf_ut_..."
                  className="w-full px-3 py-2 rounded bg-surface-base border border-border-strong font-mono text-xs text-text-primary"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="move-to-byoc-account-id-input" className="block font-semibold text-text-secondary mb-1">
                    Cloudflare Account ID
                  </label>
                  <input
                    id="move-to-byoc-account-id-input"
                    data-testid="move-to-byoc-account-id-input"
                    type="text"
                    value={byocAccountIdInput}
                    onChange={(e) => setByocAccountIdInput(e.target.value)}
                    className="w-full px-3 py-1.5 rounded bg-surface-base border border-border font-mono text-xs text-text-primary"
                  />
                </div>
                <div>
                  <label htmlFor="move-to-byoc-account-name-input" className="block font-semibold text-text-secondary mb-1">
                    Account Label
                  </label>
                  <input
                    id="move-to-byoc-account-name-input"
                    data-testid="move-to-byoc-account-name-input"
                    type="text"
                    value={byocAccountNameInput}
                    onChange={(e) => setByocAccountNameInput(e.target.value)}
                    className="w-full px-3 py-1.5 rounded bg-surface-base border border-border text-xs text-text-primary"
                  />
                </div>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-border">
              <button
                type="button"
                onClick={() => setMoveToByocModalOpen(false)}
                className="px-3 py-1.5 rounded bg-surface-control border border-border text-xs text-text-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="move-to-byoc-submit-button"
                disabled={promotingToByoc || !byocGate.allowed}
                title={byocGate.reason ?? undefined}
                onClick={() => {
                  void (async () => {
                    setPromotingToByoc(true);
                    setActionError(null);
                    try {
                      const res = await promoteSandboxToByoc(displayProjectName, {
                        orgId: activeOrg?.id,
                        token: byocTokenInput.trim() || undefined,
                        accountId: byocAccountIdInput.trim() || undefined,
                        accountName: byocAccountNameInput.trim() || undefined,
                      });
                      // Story 11.20: what the answer says; a field it leaves out shows as unknown, never assumed.
                      setPromotedByocResult(promotedByocFacts(res));
                      setTopBarSandbox(null);
                      if (res.environment) {
                        setTopBarEnvironments([res.environment]);
                      }
                      setMoveToByocModalOpen(false);
                      window.dispatchEvent(new CustomEvent("studio:environments-updated"));
                    } catch (err) {
                      setActionError(err instanceof Error ? err.message : "Failed to promote sandbox to BYOC");
                    } finally {
                      setPromotingToByoc(false);
                    }
                  })();
                }}
                className="px-4 py-1.5 rounded platinum text-on-platinum font-bold type-caption hover:opacity-90 disabled:opacity-50"
              >
                {promotingToByoc ? "Promoting to BYOC…" : "Promote Sandbox to My Cloudflare Account"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
