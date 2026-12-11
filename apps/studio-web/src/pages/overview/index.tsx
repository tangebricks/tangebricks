import { CubeIcon } from "@phosphor-icons/react";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { describeError } from "../../copy/errors.ts";
import { readinessCopy, subjectOfIssue } from "../../copy/readiness.ts";
import { useApprovals } from "../../data/approvals.ts";
import { useEnvironments } from "../../data/environments.ts";
import { useProjectPeople } from "../../data/people.ts";
import { timelineChangeNames } from "../../copy/change-names.ts";
import { useEnvironmentHealth } from "../../data/health.ts";
import { useCan } from "../../data/permissions.ts";
import { useProposals } from "../../data/proposals.ts";
import { useReadinessIssues } from "../../data/readiness.ts";
import { useSandbox, useSandboxAppTables, useTryYourApp, useTryYourAppState } from "../../data/sandbox.ts";
import { isBlankProject } from "../../data/templates.ts";
import { useTimeline } from "../../data/timeline.ts";
import { navigateToTarget } from "../../shell/navigate-target.ts";
import { openDeploy } from "../../shell/open-deploy.ts";
import { sandboxSampleRequestPath } from "../../api.ts";
import { inboxCount } from "../../shell/sidebar-items.ts";
import { useStudioStore } from "../../store.ts";
import type { StudioValidationIssue } from "../../types.ts";
import { Callout } from "../../ui/callout.tsx";
import { EmptyState } from "../../ui/empty-state.tsx";
import type { ErrorStateProps } from "../../ui/error-state.tsx";
import { PageHeader } from "../../ui/page-header.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { RecentActivity } from "./activity.tsx";
import { NeedsAttention } from "./attention.tsx";
import { WhatsInYourApp } from "./contents.tsx";
import type { ContentItem } from "./contents.tsx";
import {
  RECENT_ACTIVITY,
  activityRow,
  choseStartEmpty,
  deployEnvOf,
  deployState,
  failingWorkflows,
  fixTarget,
  isEmptyProject,
  nextAction,
  rememberStartEmpty,
} from "./state.ts";
import { StatusPanel } from "./status.tsx";
import { TemplatePicker } from "./templates.tsx";
import { TryYourApp } from "./try.tsx";
import { tryAnnouncement, tryIsLive, tryView } from "./try-state.ts";

// Story 8.8 (EXPERIENCE.md Overview; AD-2, AD-7, AD-10, AD-13): Overview for a project with content. It tells a builder
// where the app stands and what to do next: a status sentence with one next action (a blocking issue, then Inbox items,
// then never tried, then changes not live, then nothing), the revision rail, Needs attention with Fix jumps, What's in
// your app and Recent activity. Everything comes from react-query hooks and store selectors in src/data/, which the
// project WebSocket keeps fresh (Overview handles no frames of its own and never polls). An empty project shows story
// 8.9's template picker ("What are you building?") when it is blank, or, once the person chose "Start empty" this session
// (or when it holds something a template would overwrite), a teaching
// empty state that leads to Bricks.

/** How often the ages ("5 min ago") are worked out again; a clock, not a data poll. */
const AGE_TICK_MS = 30_000;

function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), AGE_TICK_MS);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/**
 * A one-second display clock (a running step's elapsed time) that ticks only while `isActive(now)` holds: once the try is
 * stopped, finished or failed it stops. It fetches nothing.
 */
function useTicking<T>(read: (now: number) => T, isActive: (value: T) => boolean): T {
  const [now, setNow] = useState(() => Date.now());
  const value = read(now);
  const active = isActive(value);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return value;
}

function errorProps(error: unknown, retry: () => void, retrying: boolean): ErrorStateProps {
  const described = describeError(error);
  return { sentence: described.text, onRetry: retry, retrying, ...(described.details ? { details: described.details } : {}) };
}

export function OverviewPage({ project }: { project: string }) {
  const navigate = useNavigate();
  const now = useNow();
  const userId = useStudioStore((s) => s.user?.id ?? null);
  const people = useProjectPeople(project);
  const orgId = useStudioStore((s) => s.activeOrgId);
  const environment = useStudioStore((s) => s.view.environment);
  const projectState = useStudioStore((s) => s.projectState);
  const catalog = useStudioStore((s) => s.catalog);
  const latestRevision = useStudioStore((s) => s.currentRevision);
  const jumpToValidationIssue = useStudioStore((s) => s.jumpToValidationIssue);
  // Story 8.9: "Start empty" for this project, this session (state.ts keeps it in sessionStorage).
  const [startEmpty, setStartEmpty] = useState<{ project: string; chosen: boolean }>(() => ({ project, chosen: choseStartEmpty(project) }));
  const startedEmpty = startEmpty.project === project ? startEmpty.chosen : choseStartEmpty(project);
  // Review fix 4: which view shows, and where focus goes when it is replaced: the content Overview's title after a
  // template goes in, the picker's after its Undo, the empty state's page title after Start empty.
  const view = !projectState ? "loading" : isBlankProject(projectState) && !startedEmpty ? "picker" : isEmptyProject(projectState) ? "empty" : "content";
  const titleRef = useRef<HTMLHeadingElement>(null);
  const [focusWanted, setFocusWanted] = useState<"picker" | "empty" | "content" | null>(null);
  useEffect(() => {
    if (focusWanted === null || focusWanted !== view) return;
    titleRef.current?.focus();
    setFocusWanted(null);
  }, [focusWanted, view]);

  const issues = useReadinessIssues();
  const proposals = useProposals(project);
  const approvals = useApprovals(project);
  // One environments source with the shell's top bar (review fix 7). Its payload carries the running sandbox; the
  // sandbox endpoint is asked only for what it alone knows, whether a sandbox deploy was ever recorded, and only when the
  // payload can't tell that the app was tried (no sandbox summary and nothing deployed anywhere).
  const environments = useEnvironments(project, orgId);
  const envSandbox = environments.data?.sandbox;
  const needLastDeploy =
    environments.isSuccess &&
    (envSandbox === undefined || (envSandbox === null && !environments.data.environments.some((e) => typeof e.deployedRev === "number")));
  // Story 8.11: Try your app reads the latest sandbox deploy while nothing runs in preview or production (the sandbox is
  // where the app is tried); the deploy's frames keep the same entry current whether or not it was read.
  const trying = environments.isSuccess && !environments.data.environments.some((e) => typeof e.deployedRev === "number");
  const sandbox = useSandbox(project, orgId, needLastDeploy || trying);
  const tryRequest = useTryYourAppState(project);
  const startTry = useTryYourApp(project, orgId);
  const lastDeploy = sandbox.data?.lastDeploy ?? null;
  const tryState = useTicking((tickNow) => tryView(lastDeploy, tryRequest, tickNow), tryIsLive);
  const tryRunning = tryIsLive(tryState);
  const timeline = useTimeline(project, {}, now);

  const editGate = useCan("edit_blueprint");
  const deployGate = useCan("deploy");

  const env = environment === "preview" ? undefined : environment;
  const search = env ? { env } : {};

  // Story 11.9: the workflows failing in the environment in view, from the health summary Monitor reads (the last 24
  // hours); asked only of a deployed Preview or Production (the sandbox keeps no health).
  const healthEnv = environment === "sandbox" ? null : environment;
  const healthDeployed = typeof environments.data?.environments.find((e) => e.envName === healthEnv)?.deployedRev === "number";
  const health = useEnvironmentHealth(project, healthEnv ?? "preview", "24h", { orgId, enabled: healthEnv !== null && healthDeployed });
  const failing = useMemo(
    () => ({
      project,
      carried: environment === "production" ? { env: "production" as const } : {},
      workflows: healthEnv !== null && healthDeployed ? failingWorkflows(health.data?.workflows.topFailingWorkflows, projectState?.workflows) : [],
    }),
    [project, environment, healthEnv, healthDeployed, health.data, projectState?.workflows],
  );

  const blocking = issues.filter((i) => i.severity === "error");
  // Story 8.5: by the same status now as the Inbox and the sidebar (an expired request is not to review).
  const inbox = inboxCount(proposals.data ?? [], approvals.data ?? [], now);
  const deployLoaded = environments.isSuccess && (!needLastDeploy || sandbox.isSuccess);
  const deployFailed = environments.isError || (needLastDeploy && sandbox.isError);
  const deploys = useMemo(() => {
    if (!deployLoaded || !environments.data) return null;
    const summary = envSandbox !== undefined ? envSandbox : (sandbox.data?.sandbox ?? null);
    // Story 8.11: only a sandbox deploy that succeeded counts as tried; after a failed one, Try your app is still next.
    return deployState(environments.data.environments, summary, needLastDeploy && sandbox.data?.lastDeploy?.status === "succeeded");
  }, [deployLoaded, environments.data, envSandbox, needLastDeploy, sandbox.data]);
  const action = nextAction({ blocking: blocking.length, inbox, latestRevision, deploys });
  // The action waits for what it depends on: a blocking issue is known at once; Inbox items (suggested changes and
  // approval requests, review fix 2: no flip from another action to Review) and the deploy state load.
  const loading = action.kind !== "fix" && (proposals.isPending || approvals.isPending || (deploys === null && !deployFailed));
  const firstIssue = blocking[0] ? readinessCopy(blocking[0].code, subjectOfIssue(blocking[0], projectState)).sentence : undefined;
  // A Fix jumps only for an issue Studio knows: an unknown code keeps its plain sentence and Details, with no jump that
  // could land somewhere unrelated (review fix 4).
  const fixable = (issue: StudioValidationIssue) => readinessCopy(issue.code).known;
  const firstFixable = blocking.find(fixable);

  const fix = (issue: StudioValidationIssue) => {
    // The store's jump (as the issues list does it): the inspector opens on its tab with the field the issue names
    // highlighted; the router opens the object's own URL: the brick, the data table, or the workflow with its step
    // (`?step=`). The data table page has no field highlight yet: the jump lands on the table.
    jumpToValidationIssue(issue, { navigate: false });
    navigateToTarget(navigate, fixTarget(issue, project, env));
  };
  const showNeeds = () => document.getElementById("overview-attention-title")?.scrollIntoView({ block: "start" });
  const openInbox = () => void navigate({ to: "/p/$project/inbox", params: { project }, search });
  const openHistory = () => void navigate({ to: "/p/$project/history", params: { project }, search });
  const openConnections = () => void navigate({ to: "/p/$project/connections", params: { project }, search });
  // Story 8.11: Try your app starts the sandbox deploy here; focus moves to the section that shows it.
  const tryReason = deployGate.reason ?? (tryRunning ? "Studio is trying your app now." : null);
  const [focusTry, setFocusTry] = useState(false);
  // A second press before the first request's state shows (a double click) starts nothing: the ref holds until it settles.
  const startingTry = useRef(false);
  const startTrying = () => {
    if (tryReason !== null || startingTry.current || startTry.isPending) return;
    startingTry.current = true;
    startTry.mutate(
      {
        previousDeployId: lastDeploy?.deployId ?? null,
        lastTryMs: lastDeploy?.status === "succeeded" ? lastDeploy.durationMs : null,
      },
      {
        onSettled: () => {
          startingTry.current = false;
        },
      },
    );
    setFocusTry(true);
  };
  useEffect(() => {
    if (!focusTry) return;
    const heading = document.getElementById("overview-try-title");
    if (!heading) return;
    heading.focus();
    setFocusTry(false);
  });

  const primary = (() => {
    switch (action.kind) {
      case "fix":
        return { onClick: () => (firstFixable ? fix(firstFixable) : showNeeds()), disabledReason: editGate.reason };
      case "review":
        // Opening the Inbox is navigation: every role may read it (story 13.6); the Inbox gates the decisions.
        return { onClick: openInbox, disabledReason: null };
      case "try":
        return { onClick: startTrying, disabledReason: tryReason };
      case "deploy":
        return { onClick: () => openDeploy({ project, envName: deployEnvOf(action.live) }), disabledReason: deployGate.reason };
      default:
        return { onClick: () => undefined, disabledReason: null };
    }
  })();

  const deployError = deployFailed
    ? errorProps(
        environments.isError ? environments.error : sandbox.error,
        () => {
          if (environments.isError) void environments.refetch();
          else if (sandbox.isError) void sandbox.refetch();
        },
        environments.isFetching || sandbox.isFetching,
      )
    : null;

  const contents = useMemo(() => {
    const attention = (match: (i: StudioValidationIssue) => boolean, word: string) => (issues.some(match) ? word : undefined);
    const bricks: ContentItem[] = (projectState?.bricks ?? []).map((b) => ({
      id: b.id,
      name: catalog[b.id]?.ui?.displayName ?? b.id,
      attention: attention((i) => i.brickId === b.id, "Needs setup"),
    }));
    const tables: ContentItem[] = (projectState?.entities ?? []).map((e) => ({
      id: e.name,
      name: e.name,
      attention: attention((i) => i.entityName === e.name, "Needs attention"),
    }));
    const workflows: ContentItem[] = (projectState?.workflows ?? []).map((w) => ({
      id: w.id,
      name: w.name?.trim() ? w.name : w.id,
      attention: attention((i) => i.workflowId === w.id, "Needs attention"),
    }));
    const connections: ContentItem[] = Object.keys(projectState?.integrations ?? {}).map((app) => ({ id: app, name: app }));
    return { bricks, tables, workflows, connections };
  }, [projectState, catalog, issues]);

  // Story 13.3: workflows and steps by name (the project's, else the names the timeline's ops carried).
  const names = useMemo(() => timelineChangeNames(projectState?.workflows, timeline.data?.all ?? []), [projectState?.workflows, timeline.data]);
  const rows = useMemo(
    () => (timeline.data?.entries ?? []).slice(0, RECENT_ACTIVITY).map((entry) => activityRow(entry, userId, now, people, names)),
    [timeline.data, userId, now, people, names],
  );
  const openActivity = (id: string) => {
    if (id.startsWith("rev:")) void navigate({ to: "/p/$project/history/$revision", params: { project, revision: id.slice(4) }, search });
    else if (id.startsWith("deploy:")) void navigate({ to: "/p/$project/history", params: { project }, search: { ...search, deploy: id.slice(7) } });
    else if (id.startsWith("approval:")) void navigate({ to: "/p/$project/history", params: { project }, search: { ...search, approval: id.slice(9) } });
  };

  // Story 8.11: the section shows this tab's try while it runs or when it was refused; otherwise only while the sandbox is
  // where the app is tried (nothing deployed to preview or production): a try that runs, failed or stopped, and a
  // finished one while the sandbox is live.
  const showTry =
    tryState !== null &&
    (Boolean(tryRequest?.pending) || tryState.phase === "refused" || (trying && (tryState.phase !== "done" || deploys?.live?.env === "sandbox")));
  // The sample request reads the first data table the server can serve (in the blueprint's order).
  const appTables = useSandboxAppTables(project, orgId, showTry && tryState?.phase === "done");
  const sampleTable = appTables.data?.[0]?.entity ?? null;

  const header = <PageHeader titleRef={titleRef} title="Overview" description="Where your app stands and what to do next." />;

  if (!projectState) {
    return (
      <div data-testid="view-overview" data-state="loading" className="flex min-w-0 flex-col gap-6">
        {header}
        <Loading label="Loading the project">
          <Skeleton shape="title" className="w-1/2" />
          <Skeleton shape="control" className="w-full" />
        </Loading>
      </div>
    );
  }

  // Review fix 1: the picker's import replaces the whole blueprint, so it shows only for a blank project. One with
  // integrations, secret bindings, assets, an identity or a name but no bricks, tables or workflows gets the empty state.
  if (view === "picker") {
    return (
      <TemplatePicker
        project={project}
        search={search}
        titleRef={titleRef}
        onStartEmpty={() => {
          rememberStartEmpty(project);
          setStartEmpty({ project, chosen: true });
          setFocusWanted("empty");
        }}
        onApplied={() => setFocusWanted("content")}
        onUndone={() => setFocusWanted("picker")}
      />
    );
  }

  if (view === "empty") {
    return (
      <div data-testid="view-overview" data-state="empty" className="flex min-w-0 flex-col gap-6">
        {header}
        <div data-testid="overview-empty-state" className="rounded-md elev-sunk">
          <EmptyState
            title="Your app has nothing in it yet."
            body="Start by turning on a brick: each one adds the data tables, routes and steps a part of your app needs."
            action={{
              label: "Open Bricks",
              icon: CubeIcon,
              onClick: () => void navigate({ to: "/p/$project/bricks", params: { project }, search }),
            }}
          />
        </div>
      </div>
    );
  }

  return (
    <div data-testid="view-overview" data-state="content" className="flex min-w-0 flex-col gap-8">
      {header}
      {/* Story 8.11: always here, so the try's first line ("Starting the sandbox.") is announced as it appears. */}
      <p role="status" aria-live="polite" data-testid="overview-try-announcer" className="sr-only">
        {showTry ? tryAnnouncement(tryState, tryRequest?.lastTryMs ?? null) : ""}
      </p>
      <StatusPanel
        action={action}
        firstIssue={firstIssue}
        loading={loading}
        deployError={deployError}
        latestRevision={latestRevision}
        stops={deploys?.stops ?? []}
        live={deploys?.live ?? null}
        primary={primary}
        onSeeHistory={openHistory}
      />
      {showTry && tryState ? (
        <TryYourApp
          view={tryState}
          lastTryMs={tryRequest?.lastTryMs ?? null}
          samplePath={sampleTable ? sandboxSampleRequestPath(project, sampleTable) : null}
          sampleTable={sampleTable}
          onRetry={startTrying}
          retryReason={tryReason}
          onOpenConnections={openConnections}
        />
      ) : null}
      {proposals.isError || approvals.isError ? (
        <div data-testid="overview-inbox-error">
          <Callout
            variant="info"
            title="Studio couldn't check your Inbox."
            details={describeError(proposals.isError ? proposals.error : approvals.error).details ?? undefined}
            action={{
              label: "Try again",
              onClick: () => {
                if (proposals.isError) void proposals.refetch();
                if (approvals.isError) approvals.refetch();
              },
            }}
          >
            Suggested changes waiting for you may not be counted above.
          </Callout>
        </div>
      ) : null}
      <NeedsAttention
        issues={issues}
        named={projectState}
        onFix={editGate.allowed ? fix : null}
        canFix={fixable}
        fixReason={editGate.reason}
        failing={failing}
      />
      <WhatsInYourApp project={project} search={search} {...contents} />
      <RecentActivity
        project={project}
        search={search}
        rows={rows}
        loading={timeline.isPending && timeline.fetchStatus !== "idle"}
        error={timeline.isError ? errorProps(timeline.error, () => void timeline.refetch(), timeline.isFetching) : undefined}
        onOpen={openActivity}
        onOpenHistory={openHistory}
      />
    </div>
  );
}
