import { DesktopIcon } from "@phosphor-icons/react";
import { useSearch } from "@tanstack/react-router";
import { useEffect, useId, useMemo, useState } from "react";
import { DEPLOYS_COPY, environmentName } from "../../copy/deploys.ts";
import { describeError } from "../../copy/errors.ts";
import { PHONE_DEPLOYS_COPY as COPY } from "../../copy/phone-deploys.ts";
import { useDeployments } from "../../data/deployments.ts";
import { useEnvironments } from "../../data/environments.ts";
import type { EnvironmentsPayload } from "../../data/environments.ts";
import { useEnvironmentHealth } from "../../data/health.ts";
import { useSandbox } from "../../data/sandbox.ts";
import { DEPLOY_ENVIRONMENTS, isDeployed, sandboxRevision } from "../../pages/_shared/deploy-face.ts";
import type { DeployEnvironment } from "../../pages/_shared/deploy-face.ts";
import { useStudioStore } from "../../store.ts";
import { Callout } from "../../ui/callout.tsx";
import { ErrorState } from "../../ui/error-state.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { usePageLink } from "../open-on-desktop.tsx";
import { EnvironmentCardsPhone, RETRY } from "./cards.tsx";
import { DeployHistoryPhone } from "./history.tsx";
import { useProjectPeople } from "../../data/people.ts";

// Story 12.13 (EXPERIENCE.md Deploys; Responsive & Platform; AD-12): the phone's Deploys at /p/$project/deploys. The
// three environment cards stacked (name, health dot and its word, the revision in large mono, the meta line), and the
// deploy history of the environment in `?env=` (Preview when omitted), as on the desktop page. The data comes from the
// same src/data hooks (environments, health, deployments, sandbox), which the project socket keeps fresh. Choosing an
// environment is a link. Read-only: no deploy, rollback, promote or upgrade action; the page says to open it on a
// computer for those. Loading, empty (never deployed), error (Retry refetches) and a viewer (the same page) are handled.

/** Ticks once a minute, so "5 min ago" stays true while the page is open. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);
  return now;
}

/** The environment in the URL (`?env=`, validated by the route); Preview when omitted. */
function useEnvironmentInUrl(): DeployEnvironment {
  const env = (useSearch({ strict: false }) as { env?: unknown }).env;
  return env === "production" || env === "sandbox" ? env : "preview";
}

/** Where the desktop page has Deploy, Roll back, Promote and the Upgrades: the page's link, to open on a computer. */
function OnDesktop() {
  const link = usePageLink();
  const id = useId();
  return (
    <section aria-labelledby={id} data-testid="phone-deploys-on-desktop" className="mx-4 flex min-w-0 flex-col gap-2 rounded-md elev-sunk px-3 py-3">
      <h2 id={id} className="flex items-center gap-2 type-label text-text-primary">
        <DesktopIcon size={16} aria-hidden="true" className="shrink-0 text-text-muted" />
        {COPY.desktop.title}
      </h2>
      <p className="type-body text-text-secondary">{COPY.desktop.body}</p>
      <p aria-label={COPY.desktop.linkLabel} className="min-w-0 rounded px-2 py-1 type-mono break-all text-text-primary select-all">
        {link}
      </p>
    </section>
  );
}

export function PhoneDeploys({ project }: { project: string }) {
  const orgId = useStudioStore((s) => s.activeOrgId);
  const userId = useStudioStore((s) => s.user?.id ?? null);
  const people = useProjectPeople(project);
  const projectRevision = useStudioStore((s) => s.currentRevision);
  const env = useEnvironmentInUrl();
  const now = useNow();

  const environments = useEnvironments(project, orgId);
  const records = useMemo(() => {
    const out: Partial<Record<"preview" | "production", EnvironmentsPayload["environments"][number]>> = {};
    for (const record of environments.data?.environments ?? []) out[record.envName] = record;
    return out;
  }, [environments.data]);
  const previewHealth = useEnvironmentHealth(project, "preview", "24h", { orgId, enabled: isDeployed(records.preview) });
  const productionHealth = useEnvironmentHealth(project, "production", "24h", { orgId, enabled: isDeployed(records.production) });
  const cloudflareEnv = env === "sandbox" ? null : env;
  const deployments = useDeployments(project, cloudflareEnv ?? "preview", { orgId, enabled: cloudflareEnv !== null });
  const sandbox = useSandbox(project, orgId, env === "sandbox");

  const title = <h1 className="px-4 type-h1 text-text-primary">{DEPLOYS_COPY.title}</h1>;

  if (environments.isPending) {
    return (
      <div data-testid="phone-deploys" data-state="loading" data-env={env} className="flex min-w-0 flex-col gap-4 py-4">
        {title}
        <div className="px-4">
          <Loading label={DEPLOYS_COPY.loading}>
            {DEPLOY_ENVIRONMENTS.map((name) => (
              <Skeleton key={name} shape="control" className="w-full" />
            ))}
          </Loading>
        </div>
      </div>
    );
  }

  if (environments.isError) {
    const details = describeError(environments.error).details;
    return (
      <div data-testid="phone-deploys" data-state="error" data-env={env} className="flex min-w-0 flex-col gap-4 py-4">
        {title}
        <div className="px-4">
          <ErrorState
            sentence={COPY.error}
            onRetry={() => void environments.refetch()}
            retrying={environments.isFetching}
            retryData={RETRY}
            {...(details ? { details } : {})}
          />
        </div>
      </div>
    );
  }

  const sandboxSummary = sandbox.data?.sandbox ?? environments.data?.sandbox ?? null;
  const neverDeployed = !isDeployed(records.preview) && !isDeployed(records.production) && sandboxSummary === null;
  const unhealthy = (["production", "preview"] as const).filter((name) => (name === "preview" ? previewHealth : productionHealth).isError);
  // As on the desktop page: the newer of the store's revision and the environments answer's, so "Up to date" is never stale.
  const currentRevision = Math.max(projectRevision, records.preview?.currentRev ?? 0, records.production?.currentRev ?? 0);

  return (
    <div data-testid="phone-deploys" data-state={neverDeployed ? "empty" : "ready"} data-env={env} className="flex min-w-0 flex-col gap-6 py-4">
      <header className="flex min-w-0 flex-col gap-1">
        {title}
        <p className="px-4 type-body text-text-secondary">{neverDeployed ? COPY.nothingDeployed : DEPLOYS_COPY.description}</p>
      </header>
      {unhealthy.length > 0 ? (
        <div data-testid="phone-deploys-partial" className="px-4">
          <Callout variant="warn" title={DEPLOYS_COPY.partialTitle(unhealthy.map(environmentName))}>
            {DEPLOYS_COPY.partialBody}
          </Callout>
        </div>
      ) : null}
      <EnvironmentCardsPhone
        project={project}
        selected={env}
        records={records}
        sandbox={sandboxSummary}
        health={{ preview: previewHealth, production: productionHealth }}
        currentRevision={currentRevision}
        now={now}
      />
      <DeployHistoryPhone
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
        now={now}
      />
      <OnDesktop />
    </div>
  );
}
