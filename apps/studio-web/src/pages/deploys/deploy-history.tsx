import { ArrowCounterClockwiseIcon, RocketLaunchIcon, SquaresFourIcon } from "@phosphor-icons/react";
import type { EnvironmentDeploymentRecordPayload, SandboxLastDeployPayload, StudioSandboxSummaryPayload } from "../../api.ts";
import { DEPLOYS_COPY, environmentName } from "../../copy/deploys.ts";
import { describeError } from "../../copy/errors.ts";
import type { Permission } from "../../data/permissions.ts";
import { Table } from "../../ui/table.tsx";
import type { TableAction, TableColumn } from "../../ui/table.tsx";
import { Tag } from "../../ui/tag.tsx";
import { absoluteTime, relativeAge } from "../../copy/time.ts";
import { actionWord, resultFace } from "./deploy-face.ts";
import { deploySucceeded, liveDeployIndex } from "../_shared/status-map.ts";
import type { DeployEnvironment } from "./deploy-face.ts";
import { authorDisplayName } from "../../data/people.ts";
import type { People } from "../../data/people.ts";

// Story 11.1 (EXPERIENCE.md Deploys; component-specs 10): the deploy history of the environment the page shows, from the
// deployments API (newest first), or for the sandbox its latest deploy from the sandbox API (it keeps only that one).
// Every successful row but the live one can be rolled back to, through the rollback sheet (story 11.5), for a role that
// may roll back. Story 13.4: the live row is the newest deploy that succeeded, never a failed, cancelled or unknown one.

interface HistoryRow {
  id: string;
  version: string;
  revision: number | null;
  action: string;
  status: string;
  by: string;
  at: string;
  live: boolean;
  rolledBack: boolean;
  deployment: EnvironmentDeploymentRecordPayload | null;
}

export interface DeployHistoryProps {
  env: DeployEnvironment;
  /** The Cloudflare environment's deploys (absent for the sandbox). */
  deployments?: { data?: EnvironmentDeploymentRecordPayload[]; isPending: boolean; isError: boolean; error: unknown; isFetching: boolean; refetch: () => void };
  /** The sandbox's latest deploy and the revision it runs (the sandbox only). */
  sandbox?: {
    lastDeploy: SandboxLastDeployPayload | null;
    revision: number | null;
    /** The sandbox's own status: only an active sandbox runs its last deploy (an expired or moved one runs nothing). */
    status: StudioSandboxSummaryPayload["status"] | null;
    isPending: boolean;
    isError: boolean;
    error: unknown;
    isFetching: boolean;
    refetch: () => void;
  };
  userId: string | null;
  /** The org's people, to name who deployed (story 12.15). */
  people?: People;
  deployGate: Permission;
  rollbackGate: Permission;
  onDeploy: (env: "preview" | "production") => void;
  onRollback: (env: "preview" | "production", target: EnvironmentDeploymentRecordPayload, current: EnvironmentDeploymentRecordPayload | null) => void;
  onOpenOverview: () => void;
  now: number;
}

function rowsOf(props: DeployHistoryProps): HistoryRow[] {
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
        rolledBack: false,
        deployment: null,
      },
    ];
  }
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
    rolledBack: Boolean(d.rollbackFromDeploymentId),
    deployment: d,
  }));
}

export function DeployHistory(props: DeployHistoryProps) {
  const { env, deployGate, rollbackGate, onDeploy, onRollback, onOpenOverview, now } = props;
  const name = environmentName(env);
  const read = env === "sandbox" ? props.sandbox : props.deployments;
  const rows = rowsOf(props);
  const live = rows.find((r) => r.live)?.deployment ?? null;

  const columns: TableColumn<HistoryRow>[] = [
    ...(env === "sandbox" ? [] : [{ id: "version", header: DEPLOYS_COPY.history.version, value: (r: HistoryRow) => r.version, kind: "mono" as const }]),
    { id: "revision", header: DEPLOYS_COPY.history.revision, value: (r) => (r.revision !== null ? DEPLOYS_COPY.revision(r.revision) : ""), kind: "mono" },
    {
      id: "action",
      header: DEPLOYS_COPY.history.action,
      value: (r) => actionWord(r.action),
      cell: (r) => (
        <span className="inline-flex min-w-0 items-center gap-2">
          <span className="truncate">{actionWord(r.action)}</span>
          {r.live ? <Tag status="ok">{DEPLOYS_COPY.history.live}</Tag> : null}
        </span>
      ),
    },
    {
      id: "status",
      header: DEPLOYS_COPY.history.status,
      value: (r) => resultFace(r.status).word,
      cell: (r) => {
        const result = resultFace(r.status);
        return <Tag status={result.status}>{result.word}</Tag>;
      },
    },
    ...(env === "sandbox" ? [] : [{ id: "by", header: DEPLOYS_COPY.history.by, value: (r: HistoryRow) => r.by }]),
    {
      id: "when",
      header: DEPLOYS_COPY.history.when,
      value: (r) => r.at,
      cell: (r) => <span title={absoluteTime(r.at)}>{r.at ? relativeAge(r.at, now) : ""}</span>,
    },
  ];

  const rowActions =
    env !== "sandbox" && rollbackGate.allowed
      ? (row: HistoryRow): TableAction[] =>
          !row.live && row.deployment && live && deploySucceeded(row.status)
            ? [{ label: DEPLOYS_COPY.rollBackTo, icon: ArrowCounterClockwiseIcon, edits: true, onSelect: () => onRollback(env, row.deployment!, live) }]
            : []
      : undefined;

  const described = read?.isError ? describeError(read.error) : null;

  const empty =
    env === "sandbox"
      ? {
          title: DEPLOYS_COPY.history.sandboxEmptyTitle,
          body: DEPLOYS_COPY.history.sandboxEmptyBody,
          action: { label: DEPLOYS_COPY.history.openOverview, icon: SquaresFourIcon, onClick: onOpenOverview },
        }
      : {
          title: DEPLOYS_COPY.history.emptyTitle(name),
          body: DEPLOYS_COPY.history.emptyBody,
          action: deployGate.allowed
            ? { label: DEPLOYS_COPY.deploy(name), icon: RocketLaunchIcon, onClick: () => onDeploy(env) }
            : { label: DEPLOYS_COPY.deploy(name), icon: RocketLaunchIcon, onClick: () => undefined, disabledReason: deployGate.reason ?? "" },
        };

  return (
    <section aria-labelledby="deploys-history-heading" data-testid="deploys-history" data-env={env} className="flex min-w-0 flex-col gap-3">
      <h2 id="deploys-history-heading" className="type-label text-text-secondary">
        {DEPLOYS_COPY.history.heading(name)}
      </h2>
      {env === "sandbox" && rows.length > 0 ? <p className="type-caption text-text-secondary">{DEPLOYS_COPY.history.sandboxNote}</p> : null}
      <Table<HistoryRow>
        label={DEPLOYS_COPY.history.label(name)}
        columns={columns}
        rows={rows}
        rowId={(r) => r.id}
        rowLabel={(r) => (r.version ? `${r.version}, ${r.revision !== null ? DEPLOYS_COPY.revision(r.revision) : ""}` : r.id)}
        {...(rowActions ? { rowActions } : {})}
        loading={Boolean(read?.isPending)}
        {...(described && read
          ? {
              error: {
                sentence: described.text,
                onRetry: () => read.refetch(),
                retrying: read.isFetching,
                ...(described.details ? { details: described.details } : {}),
              },
            }
          : {})}
        empty={empty}
      />
    </section>
  );
}
