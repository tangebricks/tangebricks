import { useEffect, useMemo, useState } from "react";
import { PHONE_OVERVIEW_COPY as COPY } from "../../copy/phone-overview.ts";
import { useEnvironments } from "../../data/environments.ts";
import { useProjectPeople } from "../../data/people.ts";
import { useEnvironmentHealth } from "../../data/health.ts";
import { useReadinessIssues } from "../../data/readiness.ts";
import { useTimeline } from "../../data/timeline.ts";
import { environmentHealth, isDeployed, sandboxHealth } from "../../pages/_shared/deploy-face.ts";
import { RECENT_ACTIVITY, activityRow, changesNotLive, deployState, failingWorkflows, isEmptyProject } from "../../pages/_shared/overview-state.ts";
import { useStudioStore } from "../../store.ts";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { OpenOnDesktop } from "../open-on-desktop.tsx";
import { usePhoneProject } from "../project-state.ts";
import { ActivitySection, AttentionSection, ContentsSection, StatusSection } from "./sections.tsx";
import type { PhoneStop } from "./sections.tsx";

// Story 12.8 (EXPERIENCE.md Overview; Responsive & Platform; AD-12): the phone's Overview at /p/$project/overview. Where
// the app runs (each environment's health word and revision, and the changes not live), what's in it (bricks, and the
// workflows, each linking to its own URL), what needs attention (each sentence, with "Open on desktop" in place of Fix)
// and the recent activity (each row linking into History). Read-only: no template picking, no Try your app, no deploy,
// no Fix. The data comes from the same src/data hooks and store selectors the desktop Overview reads, so the project
// socket keeps it fresh. An empty project says that building it is done on a computer. Each section loads, fails (with
// Retry, a refetch) and shows on its own, so a partial answer still shows the rest; a viewer sees the same page.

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

export function PhoneOverview({ project }: { project: string }) {
  const now = useNow();
  const orgId = useStudioStore((s) => s.activeOrgId);
  const userId = useStudioStore((s) => s.user?.id ?? null);
  const people = useProjectPeople(project);
  // Story 13.5 (audit P1-17): only the URL's project, so a switch shows loading, never the last project's contents.
  const { state: projectState, revision: latestRevision } = usePhoneProject(project);
  const catalog = useStudioStore((s) => s.catalog);
  const issues = useReadinessIssues();
  const environments = useEnvironments(project, orgId);
  const records = environments.data?.environments;
  const preview = records?.find((e) => e.envName === "preview");
  const production = records?.find((e) => e.envName === "production");
  const previewHealth = useEnvironmentHealth(project, "preview", "24h", { orgId, enabled: isDeployed(preview) });
  const productionHealth = useEnvironmentHealth(project, "production", "24h", { orgId, enabled: isDeployed(production) });
  const timeline = useTimeline(project, {}, now);

  const deploys = useMemo(() => (records ? deployState(records, environments.data?.sandbox ?? null, false) : null), [records, environments.data]);
  const stops: PhoneStop[] = (deploys?.stops ?? []).map((stop) => ({
    stop,
    health:
      stop.env === "sandbox"
        ? sandboxHealth(environments.data?.sandbox)
        : environmentHealth(stop.env === "production" ? production : preview, stop.env === "production" ? productionHealth : previewHealth),
  }));
  // The failing workflows of the environment users are on: production when it runs something, else preview.
  const liveHealth = isDeployed(production) ? productionHealth : previewHealth;
  const failing = failingWorkflows(liveHealth.data?.workflows.topFailingWorkflows, projectState?.workflows);

  const contents = useMemo(() => {
    const flag = (match: (i: (typeof issues)[number]) => boolean, word: string) => (issues.some(match) ? word : undefined);
    return {
      bricks: (projectState?.bricks ?? []).map((b) => ({
        id: b.id,
        name: catalog[b.id]?.ui?.displayName ?? b.id,
        attention: flag((i) => i.brickId === b.id, "Needs setup"),
      })),
      workflows: (projectState?.workflows ?? []).map((w) => ({
        id: w.id,
        name: w.name?.trim() ? w.name : w.id,
        attention: flag((i) => i.workflowId === w.id, "Needs attention"),
      })),
    };
  }, [projectState, catalog, issues]);
  const rows = useMemo(
    () => (timeline.data?.entries ?? []).slice(0, RECENT_ACTIVITY).map((entry) => activityRow(entry, userId, now, people)),
    [timeline.data, userId, now, people],
  );

  if (!projectState) {
    return (
      <div data-testid="phone-overview" data-state="loading" className="flex min-w-0 flex-col gap-4 py-4">
        <h1 className="px-4 type-h1 text-text-primary">{COPY.title}</h1>
        <div className="px-4">
          <Loading label={COPY.loading}>
            <Skeleton shape="title" className="w-1/2" />
            <Skeleton shape="control" className="w-full" />
          </Loading>
        </div>
      </div>
    );
  }

  if (isEmptyProject(projectState)) {
    return (
      <div data-testid="phone-overview" data-state="empty" className="flex min-w-0 flex-col">
        <OpenOnDesktop page={COPY.title} title={COPY.empty.title} body={COPY.empty.body} />
      </div>
    );
  }

  return (
    <div data-testid="phone-overview" data-state="content" className="flex min-w-0 flex-col gap-8 py-4">
      <h1 className="px-4 type-h1 text-text-primary">{COPY.title}</h1>
      <StatusSection
        stops={stops}
        live={deploys?.live ?? null}
        notLive={changesNotLive(latestRevision ?? 0, deploys?.live ?? null)}
        loading={environments.isPending}
        error={environments.isError ? { error: environments.error, onRetry: () => void environments.refetch(), retrying: environments.isFetching } : null}
      />
      <AttentionSection project={project} issues={issues} named={projectState} failing={failing} />
      <ContentsSection project={project} {...contents} />
      <ActivitySection
        project={project}
        rows={rows}
        loading={timeline.isPending && timeline.fetchStatus !== "idle"}
        error={timeline.isError ? { error: timeline.error, onRetry: () => void timeline.refetch(), retrying: timeline.isFetching } : null}
      />
    </div>
  );
}
