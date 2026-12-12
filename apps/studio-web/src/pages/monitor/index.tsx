import { RocketLaunchIcon } from "@phosphor-icons/react";
import { useMemo } from "react";
import type { ReactNode } from "react";
import { environmentName } from "../../copy/deploys.ts";
import { describeError } from "../../copy/errors.ts";
import { MONITOR_COPY } from "../../copy/monitor.ts";
import { useEnvironments } from "../../data/environments.ts";
import { useEnvironmentHealth } from "../../data/health.ts";
import { useCan } from "../../data/permissions.ts";
import { MONITOR_TABS, MONITOR_WINDOWS } from "../../navigation.ts";
import type { MonitorTab } from "../../navigation.ts";
import { openDeploy } from "../../shell/open-deploy.ts";
import { useStudioStore } from "../../store.ts";
import { Callout } from "../../ui/callout.tsx";
import { EmptyState } from "../../ui/empty-state.tsx";
import { ErrorState } from "../../ui/error-state.tsx";
import { ChipGroup, FilterChip } from "../../ui/filter-chip.tsx";
import { PageHeader } from "../../ui/page-header.tsx";
import { TabBar } from "../../ui/tabs.tsx";
import { FailingTab } from "./failing-tab.tsx";
import type { FailingHealth } from "./failing-tab.tsx";
import { HealthCards } from "./health-cards.tsx";
import { analyticsMissing } from "./health-face.ts";
import { LogsTab } from "./logs-tab.tsx";
import type { MonitorLinkContext } from "./runs-face.tsx";
import { RunsTab } from "./runs-tab.tsx";

// Story 11.6 (EXPERIENCE.md Monitor, State Patterns; AD-1, AD-2, AD-7, AD-10, AD-13; epic R6, R18): the Monitor page on
// the new shell. Six health cards for the environment in the URL (`env`, Preview when omitted) over the window in the URL
// (`window`, the last 24 hours when omitted), from the environment health API; a partial callout when Cloudflare's
// analytics are not in the numbers; and the tab bar (`tab`: Runs, Logs, Failing), each tab its own file (Runs and
// Failing since story 11.7, Logs since story 11.8). An environment that runs nothing teaches what Monitor is for and
// offers its deploy; the sandbox, which keeps no health data, points to Preview.

type ViewState = "loading" | "error" | "ready" | "not-deployed" | "sandbox";

export function MonitorPage() {
  const projectId = useStudioStore((s) => s.activeProjectId);
  const orgId = useStudioStore((s) => s.activeOrgId);
  const env = useStudioStore((s) => s.view.environment);
  const healthWindow = useStudioStore((s) => s.view.monitorWindow);
  const tab = useStudioStore((s) => s.view.monitorTab);
  const setView = useStudioStore((s) => s.setView);
  const reviewing = useStudioStore((s) => s.activeProposalId ?? s.requestedProposalId);
  const projectWorkflows = useStudioStore((s) => s.projectState?.workflows);
  // AD-13: the empty state's Deploy; the shell's deploy entry point asks again where it opens.
  const deployGate = useCan("deploy");

  const environments = useEnvironments(projectId, orgId);
  const healthEnv = env === "sandbox" ? null : env;
  const record = healthEnv ? environments.data?.environments.find((candidate) => candidate.envName === healthEnv) : undefined;
  const deployed = typeof record?.deployedRev === "number";
  const health = useEnvironmentHealth(projectId, healthEnv ?? "preview", healthWindow, { orgId, enabled: healthEnv !== null && deployed });

  const envLabel = environmentName(env);
  // Story 11.7: what the Runs and Failing tabs list runs with (the runs API covers Preview and Production).
  const workflows = useMemo(() => (projectWorkflows ?? []).map((w) => ({ id: w.id, name: w.name })), [projectWorkflows]);
  const linkContext: MonitorLinkContext | null =
    projectId && healthEnv
      ? {
          project: projectId,
          env: healthEnv,
          window: healthWindow,
          carried: { ...(healthEnv === "production" ? { env: "production" as const } : {}), ...(reviewing ? { proposal: reviewing } : {}) },
          workflows,
        }
      : null;
  // Failing reads the summary the cards read; an environment that runs nothing has none.
  // While the environments load, or when they fail, Failing says so rather than "not deployed".
  const failingHealth: FailingHealth | null = environments.isPending
    ? { isPending: true, isError: false, isFetching: true, error: null, refetch: () => undefined }
    : environments.isError
      ? { isPending: false, isError: true, isFetching: environments.isFetching, error: environments.error, refetch: () => void environments.refetch() }
      : healthEnv !== null && deployed
        ? { ...health, refetch: () => void health.refetch(), data: health.data }
        : null;
  const windowSwitch = (
    <ChipGroup label={MONITOR_COPY.windowLabel}>
      {MONITOR_WINDOWS.map((value) => (
        <FilterChip key={value} pressed={healthWindow === value} data-testid={`monitor-window-${value}`} onClick={() => setView({ monitorWindow: value })}>
          {MONITOR_COPY.windows[value]}
        </FilterChip>
      ))}
    </ChipGroup>
  );
  const deploy = () => {
    if (!deployGate.allowed || !projectId || !healthEnv) return;
    openDeploy({ project: projectId, envName: healthEnv });
  };

  let state: ViewState;
  let body: ReactNode;
  if (environments.isPending) {
    state = "loading";
    body = <HealthCards label={MONITOR_COPY.loading} summary={null} />;
  } else if (environments.isError) {
    state = "error";
    body = <PageError error={environments.error} retrying={environments.isFetching} onRetry={() => void environments.refetch()} />;
  } else if (healthEnv === null) {
    state = "sandbox";
    body = (
      <div data-testid="monitor-sandbox" className="rounded-md elev-1">
        <EmptyState
          title={MONITOR_COPY.sandboxTitle}
          body={MONITOR_COPY.sandboxBody}
          action={{ label: MONITOR_COPY.showPreview, onClick: () => setView({ environment: "preview" }) }}
        />
      </div>
    );
  } else if (!deployed) {
    state = "not-deployed";
    body = (
      <div data-testid="monitor-not-deployed" className="rounded-md elev-1">
        <EmptyState
          title={MONITOR_COPY.notDeployedTitle(envLabel)}
          body={MONITOR_COPY.notDeployedBody(envLabel)}
          action={{
            label: MONITOR_COPY.deploy(envLabel),
            icon: RocketLaunchIcon,
            onClick: deploy,
            ...(deployGate.allowed ? {} : { disabledReason: deployGate.reason ?? "" }),
          }}
        />
      </div>
    );
  } else if (health.isError) {
    state = "error";
    body = <PageError error={health.error} retrying={health.isFetching} onRetry={() => void health.refetch()} />;
  } else {
    state = health.data ? "ready" : "loading";
    body = (
      <>
        {health.data && analyticsMissing(health.data) ? (
          <div data-testid="monitor-partial">
            <Callout variant="info" title={MONITOR_COPY.partialTitle}>
              {MONITOR_COPY.partialBody}
            </Callout>
          </div>
        ) : null}
        <HealthCards label={MONITOR_COPY.cardsLabel(envLabel, MONITOR_COPY.windows[healthWindow])} summary={health.data ?? null} />
      </>
    );
  }

  return (
    <div
      data-testid="view-monitor"
      data-state={state}
      data-env={env}
      data-window={healthWindow}
      data-tab={tab}
      className="flex min-h-0 min-w-0 flex-col gap-6 overflow-y-auto pr-2"
    >
      <PageHeader title={MONITOR_COPY.title} description={MONITOR_COPY.description} actions={windowSwitch} />
      {body}
      <TabBar
        label={MONITOR_COPY.tabsLabel}
        items={MONITOR_TABS.map((value) => ({ value, label: MONITOR_COPY.tabs[value] }))}
        value={tab}
        onValueChange={(next) => setView({ monitorTab: (MONITOR_TABS as readonly string[]).includes(next) ? (next as MonitorTab) : "runs" })}
        panel={
          !linkContext ? (
            <p data-testid={`monitor-tab-panel-${tab}`} className="type-body text-text-secondary">
              {tab === "logs" ? MONITOR_COPY.logsSandbox : MONITOR_COPY.runsSandbox}
            </p>
          ) : tab === "logs" ? (
            <LogsTab context={linkContext} />
          ) : tab === "failing" ? (
            <FailingTab context={linkContext} health={failingHealth} />
          ) : (
            <RunsTab context={linkContext} />
          )
        }
      />
    </div>
  );
}

function PageError({ error, retrying, onRetry }: { error: unknown; retrying: boolean; onRetry: () => void }) {
  const described = describeError(error);
  return (
    <div data-testid="monitor-error" className="rounded-md p-4 elev-1">
      <ErrorState sentence={described.text} onRetry={onRetry} retrying={retrying} {...(described.details ? { details: described.details } : {})} />
    </div>
  );
}
