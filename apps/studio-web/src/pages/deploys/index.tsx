import { LockSimpleIcon } from "@phosphor-icons/react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { EnvironmentDeploymentRecordPayload, ProjectDeployEnvironmentRecord } from "../../api.ts";
import { DEPLOYS_COPY, environmentName } from "../../copy/deploys.ts";
import { describeError } from "../../copy/errors.ts";
import { useDeployments } from "../../data/deployments.ts";
import { useEnvironments } from "../../data/environments.ts";
import { useEnvironmentHealth } from "../../data/health.ts";
import { useCan } from "../../data/permissions.ts";
import { useDeployGate } from "../../data/deploy-gate.ts";
import { useSandbox } from "../../data/sandbox.ts";
import { openDeploy } from "../../shell/open-deploy.ts";
import { useStudioStore } from "../../store.ts";
import { Callout } from "../../ui/callout.tsx";
import { Card } from "../../ui/card.tsx";
import { ErrorState } from "../../ui/error-state.tsx";
import { PageHeader } from "../../ui/page-header.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { DEPLOY_ENVIRONMENTS, isDeployed, sandboxRevision } from "./deploy-face.ts";
import type { DeployEnvironment } from "./deploy-face.ts";
import { DeployHistory } from "./deploy-history.tsx";
import { EnvironmentCards } from "./environment-cards.tsx";
import { RollbackSheet } from "./rollback-sheet.tsx";
import { UpgradesList } from "./upgrades-list.tsx";
import { useProjectPeople } from "../../data/people.ts";

// Story 11.1 (EXPERIENCE.md Deploys, State Patterns; AD-1, AD-2, AD-7, AD-13; the epic's tracer): the Deploys page on
// the new shell. Three environment cards (Production, Preview, Sandbox) from the environments API, each with its health
// from the health API, and the deploy history of the environment in the URL (`env`, Preview when omitted) from the
// deployments API (the sandbox's from the sandbox API). Deploy opens the shell's deploy entry point (the legacy deploy
// plan) on that environment; Roll back (a card's, or a history row's Roll back to this) opens the rollback sheet (story
// 11.5). Both ask the role helper where they open, and a viewer sees the lock and the reason instead of either.
// Story 11.23: under the cards, the Upgrades section (each environment's brick upgrades, Review opening the deploy plan
// at its Upgrades); `section=upgrades` opens the page there, focused once, and the param is then dropped.

interface RollbackTarget {
  envName: "preview" | "production";
  target: EnvironmentDeploymentRecordPayload;
  current: EnvironmentDeploymentRecordPayload | null;
}

/** Ticks once a minute, so "5 min ago" stays true while the page is open. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);
  return now;
}

export function DeploysPage() {
  const projectId = useStudioStore((s) => s.activeProjectId);
  const orgId = useStudioStore((s) => s.activeOrgId);
  const userId = useStudioStore((s) => s.user?.id ?? null);
  const people = useProjectPeople(useStudioStore((s) => s.activeProjectId));
  const projectRevision = useStudioStore((s) => s.currentRevision);
  const env = useStudioStore((s) => s.view.environment);
  const section = useStudioStore((s) => s.view.deploysSection);
  const setView = useStudioStore((s) => s.setView);
  const setActiveNav = useStudioStore((s) => s.setActiveNav);
  const now = useNow();

  // AD-13: the role helper decides what the page offers; the shell's deploy entry point and the rollback opener below ask
  // again, and both sheets ask again inside.
  const deployGate = useDeployGate();
  const rollbackGate = useCan("rollback");

  const environments = useEnvironments(projectId, orgId);
  const records = useMemo(() => {
    const out: Partial<Record<"preview" | "production", ProjectDeployEnvironmentRecord>> = {};
    for (const record of environments.data?.environments ?? []) out[record.envName] = record;
    return out;
  }, [environments.data]);
  const previewHealth = useEnvironmentHealth(projectId, "preview", "24h", { orgId, enabled: isDeployed(records.preview) });
  const productionHealth = useEnvironmentHealth(projectId, "production", "24h", { orgId, enabled: isDeployed(records.production) });
  const cloudflareEnv = env === "sandbox" ? null : env;
  const deployments = useDeployments(projectId, cloudflareEnv ?? "preview", { orgId, enabled: cloudflareEnv !== null });
  const sandbox = useSandbox(projectId, orgId, env === "sandbox");

  const [rollback, setRollback] = useState<RollbackTarget | null>(null);
  // A sheet opened for one project never stays open on another.
  useEffect(() => setRollback(null), [projectId]);

  const selectEnvironment = (next: DeployEnvironment) => setView({ environment: next });
  // Opened at the Upgrades once: the param goes (a replace), so the chip's line focuses it again next time.
  const upgradesFocused = useCallback(() => setView({ deploysSection: "" }, { replace: true }), [setView]);
  // Story 11.3: Deploy opens the deploy plan sheet through the shell's deploy entry point, which asks the role again.
  const deploy = (envName: DeployEnvironment) => {
    if (!deployGate.allowed || !projectId) return;
    openDeploy({ project: projectId, envName });
  };
  const openRollback = (envName: "preview" | "production", target: EnvironmentDeploymentRecordPayload, current: EnvironmentDeploymentRecordPayload | null) => {
    if (!rollbackGate.allowed) return;
    setRollback({ envName, target, current });
  };

  const header = (
    <PageHeader
      title={DEPLOYS_COPY.title}
      description={DEPLOYS_COPY.description}
      actions={
        deployGate.allowed ? undefined : (
          <span data-testid="deploys-read-only" className="inline-flex min-w-0 items-center gap-1.5 type-caption text-text-secondary">
            <LockSimpleIcon size={14} aria-hidden="true" className="shrink-0" />
            <span>{deployGate.reason}</span>
          </span>
        )
      }
    />
  );

  if (environments.isPending) {
    return (
      <div data-testid="view-deploys" data-state="loading" data-env={env} className="flex min-w-0 flex-col gap-6">
        {header}
        <div className="grid min-w-0 grid-cols-3 gap-3">
          {DEPLOY_ENVIRONMENTS.map((name) => (
            <Card key={name} title={environmentName(name)} loading />
          ))}
        </div>
        <Loading label={DEPLOYS_COPY.loading}>
          <Skeleton shape="row" className="w-full" />
          <Skeleton shape="row" className="w-full" />
        </Loading>
      </div>
    );
  }

  if (environments.isError) {
    const described = describeError(environments.error);
    return (
      <div data-testid="view-deploys" data-state="error" data-env={env} className="flex min-w-0 flex-col gap-6">
        {header}
        <div className="rounded-md p-4 elev-1">
          <ErrorState
            sentence={described.text}
            onRetry={() => void environments.refetch()}
            retrying={environments.isFetching}
            {...(described.details ? { details: described.details } : {})}
          />
        </div>
      </div>
    );
  }

  const unhealthy = (["production", "preview"] as const).filter((name) => (name === "preview" ? previewHealth : productionHealth).isError);
  // The store's revision moves with every save and agent op (state frames); the environments answer's `currentRev` only
  // when a deploy frame refreshes it. The newer of the two is what the project is at, so "Up to date" is never stale.
  const currentRevision = Math.max(projectRevision, records.preview?.currentRev ?? 0, records.production?.currentRev ?? 0);
  // One source for the Sandbox card and its history: the sandbox API's answer once it is loaded.
  const sandboxSummary = sandbox.data?.sandbox ?? environments.data?.sandbox ?? null;

  return (
    <div data-testid="view-deploys" data-state="ready" data-env={env} className="flex min-h-0 min-w-0 flex-col gap-6 overflow-y-auto pr-2">
      {header}
      {unhealthy.length > 0 ? (
        <div data-testid="deploys-partial">
          <Callout variant="warn" title={DEPLOYS_COPY.partialTitle(unhealthy.map(environmentName))}>
            {DEPLOYS_COPY.partialBody}
          </Callout>
        </div>
      ) : null}
      <EnvironmentCards
        selected={env}
        onSelect={selectEnvironment}
        records={records}
        sandbox={sandboxSummary}
        health={{ preview: previewHealth, production: productionHealth }}
        currentRevision={currentRevision}
        deployGate={deployGate}
        rollbackGate={rollbackGate}
        onDeploy={deploy}
        onRollback={openRollback}
        now={now}
      />
      {projectId ? (
        <UpgradesList
          project={projectId}
          orgId={orgId}
          deployed={{ preview: isDeployed(records.preview), production: isDeployed(records.production) }}
          deployGate={deployGate}
          focus={section === "upgrades"}
          onFocused={upgradesFocused}
        />
      ) : null}
      <DeployHistory
        key={env}
        env={env}
        {...(cloudflareEnv
          ? {
              deployments: {
                data: deployments.data,
                isPending: deployments.isPending,
                isError: deployments.isError,
                error: deployments.error,
                isFetching: deployments.isFetching,
                refetch: () => void deployments.refetch(),
              },
            }
          : {
              sandbox: {
                lastDeploy: sandbox.data?.lastDeploy ?? null,
                revision: sandboxRevision(sandboxSummary),
                status: sandboxSummary?.status ?? null,
                isPending: sandbox.isPending,
                isError: sandbox.isError,
                error: sandbox.error,
                isFetching: sandbox.isFetching,
                refetch: () => void sandbox.refetch(),
              },
            })}
        userId={userId}
        people={people}
        deployGate={deployGate}
        rollbackGate={rollbackGate}
        onDeploy={deploy}
        onRollback={openRollback}
        onOpenOverview={() => setActiveNav("overview")}
        now={now}
      />
      {rollback && projectId ? (
        // Mounted per opening, so each starts from its own dry run; a rollback still running is found by its key.
        <RollbackSheet
          key={`${rollback.envName}:${rollback.target.deployId}`}
          open={rollbackGate.allowed}
          project={projectId}
          orgId={orgId}
          envName={rollback.envName}
          target={rollback.target}
          current={rollback.current}
          onClose={() => setRollback(null)}
        />
      ) : null}
    </div>
  );
}
