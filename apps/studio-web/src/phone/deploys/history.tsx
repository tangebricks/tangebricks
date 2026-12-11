import type { useDeployments } from "../../data/deployments.ts";
import type { EnvironmentsPayload } from "../../data/environments.ts";
import type { useSandbox } from "../../data/sandbox.ts";
import { DEPLOYS_COPY, environmentName } from "../../copy/deploys.ts";
import { describeError } from "../../copy/errors.ts";
import { PHONE_DEPLOYS_COPY as COPY } from "../../copy/phone-deploys.ts";
import { relativeAge } from "../../copy/time.ts";
import { actionWord, resultFace } from "../../pages/_shared/deploy-face.ts";
import type { DeployEnvironment } from "../../pages/_shared/deploy-face.ts";
import { deploySucceeded, liveDeployIndex } from "../../pages/_shared/status-map.ts";
import { ErrorState } from "../../ui/error-state.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { Tag } from "../../ui/tag.tsx";
import { RETRY } from "./cards.tsx";
import { authorDisplayName } from "../../data/people.ts";
import type { People } from "../../data/people.ts";

// Story 12.13 (EXPERIENCE.md Deploys; component-specs 10 at 390px): the deploy history of the environment shown, newest
// first, as a list (the desktop table's columns become a row's lines): what happened and whether it is live, the result,
// the revision and version, who and when. The sandbox keeps only its latest deploy. No Roll back to this: rolling back is
// on the desktop page.

type EnvironmentDeploymentRecordPayload = NonNullable<ReturnType<typeof useDeployments>["data"]>[number];
type SandboxLastDeployPayload = NonNullable<NonNullable<ReturnType<typeof useSandbox>["data"]>["lastDeploy"]>;
type SandboxStatus = NonNullable<EnvironmentsPayload["sandbox"]>["status"];

interface Row {
  id: string;
  version: string;
  revision: number | null;
  action: string;
  status: string;
  by: string;
  at: string;
  live: boolean;
}

export interface DeployHistoryPhoneProps {
  env: DeployEnvironment;
  deployments?: { data?: EnvironmentDeploymentRecordPayload[]; isPending: boolean; isError: boolean; error: unknown; isFetching: boolean; refetch: () => void };
  sandbox?: {
    lastDeploy: SandboxLastDeployPayload | null;
    revision: number | null;
    status: SandboxStatus | null;
    isPending: boolean;
    isError: boolean;
    error: unknown;
    isFetching: boolean;
    refetch: () => void;
  };
  userId: string | null;
  /** The org's people, to name who deployed (story 12.15). */
  people?: People;
  now: number;
}

function rowsOf(props: DeployHistoryPhoneProps): Row[] {
  if (props.env === "sandbox") {
    const last = props.sandbox?.lastDeploy;
    if (!last) return [];
    return [
      {
        id: last.deployId,
        version: "",
        revision: props.sandbox?.revision ?? null,
        action: "sandbox_deploy",
        status: last.status,
        by: "",
        at: last.finishedAt ?? last.startedAt ?? "",
        live: deploySucceeded(last.status) && props.sandbox?.status === "active",
      },
    ];
  }
  // Story 13.4: live is the newest deploy that succeeded, never a newer one that failed or was cancelled.
  const list = props.deployments?.data ?? [];
  const liveIndex = liveDeployIndex(list);
  return list.map((d, index) => ({
    id: d.deployId,
    version: d.versionLabel,
    revision: d.revision,
    action: d.action,
    status: d.status,
    // Story 12.15: by name (data/people.ts), never the id.
    by: props.userId && d.actorId === props.userId ? DEPLOYS_COPY.history.you : authorDisplayName(d.actorId, props.userId, props.people),
    at: d.createdAt,
    live: index === liveIndex,
  }));
}

export function DeployHistoryPhone(props: DeployHistoryPhoneProps) {
  const { env, now } = props;
  const name = environmentName(env);
  const read = env === "sandbox" ? props.sandbox : props.deployments;
  const rows = rowsOf(props);
  const headingId = `phone-deploys-history-${env}`;
  let body;
  if (read?.isError) {
    const details = describeError(read.error).details;
    body = (
      <ErrorState
        sentence={COPY.historyError(name)}
        onRetry={() => read.refetch()}
        retrying={read.isFetching}
        retryData={RETRY}
        {...(details ? { details } : {})}
      />
    );
  } else if (read?.isPending) {
    body = (
      <Loading label={DEPLOYS_COPY.history.label(name)}>
        <Skeleton shape="row" className="w-full" />
        <Skeleton shape="row" className="w-full" />
      </Loading>
    );
  } else if (rows.length === 0) {
    body = (
      <div data-testid="phone-deploys-history-empty" className="flex min-w-0 flex-col gap-1">
        <p className="type-label text-text-primary">{env === "sandbox" ? DEPLOYS_COPY.history.sandboxEmptyTitle : COPY.emptyTitle(name)}</p>
        <p className="type-body text-text-secondary">{env === "sandbox" ? COPY.sandboxEmptyBody : COPY.emptyBody}</p>
      </div>
    );
  } else {
    body = (
      <ul aria-labelledby={headingId} className="flex min-w-0 flex-col divide-y divide-border-1 rounded-md elev-1 px-4">
        {rows.map((row) => {
          const result = resultFace(row.status);
          return (
            <li key={row.id} data-testid={`phone-deploys-row-${row.id}`} data-live={row.live ? "true" : "false"} className="flex min-w-0 flex-col gap-1 py-3">
              <span className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="min-w-0 type-body text-text-primary">{actionWord(row.action)}</span>
                {row.live ? <Tag status="ok">{DEPLOYS_COPY.history.live}</Tag> : null}
                <Tag status={result.status}>{result.word}</Tag>
              </span>
              <span className="flex min-w-0 flex-wrap items-center gap-x-2 type-caption text-text-secondary">
                {row.revision !== null ? <span className="type-mono tabular-nums">{DEPLOYS_COPY.revision(row.revision)}</span> : null}
                {row.version ? <span className="type-mono">{row.version}</span> : null}
                {row.by ? <span className="min-w-0 break-all">{row.by}</span> : null}
                {row.at ? (
                  <time dateTime={row.at} className="tabular-nums">
                    {relativeAge(row.at, now)}
                  </time>
                ) : null}
              </span>
            </li>
          );
        })}
      </ul>
    );
  }
  return (
    <section aria-labelledby={headingId} data-testid="phone-deploys-history" data-env={env} className="flex min-w-0 flex-col gap-3 px-4">
      <h2 id={headingId} className="type-h2 text-text-primary">
        {COPY.historyLabel(name)}
      </h2>
      {env === "sandbox" && rows.length > 0 ? <p className="type-caption text-text-secondary">{DEPLOYS_COPY.history.sandboxNote}</p> : null}
      {body}
    </section>
  );
}
