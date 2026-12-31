import { ArrowsClockwiseIcon, PlugsConnectedIcon, PlusIcon, PulseIcon, RobotIcon, TrashIcon } from "@phosphor-icons/react";
import { CONNECTIONS_COPY, STATUS_WORDS } from "../../copy/connections.ts";
import type { DescribedError } from "../../copy/errors.ts";
import type { AppConnections } from "../../data/connections.ts";
import type { Permission } from "../../data/permissions.ts";
import type { StudioConnectionRequest, StudioSecretMetadata } from "../../types.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { EmptyState } from "../../ui/empty-state.tsx";
import { ErrorState } from "../../ui/error-state.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { Tag } from "../../ui/tag.tsx";
import { relativeAge } from "../../copy/time.ts";
import { requesterName, secretFace } from "./secret-face.ts";
import type { Face } from "./secret-face.ts";

// Story 11.10 (EXPERIENCE.md Connections; epic R9): the project's real app connections, the ones an OAuth sign-in made,
// as the connections API lists them, and the connections an agent asked for. A row is connected only when the API says
// so; Test, Re-authorize and Delete are offered to a role that may change connections. An agent's request names the
// agent, the app and its reason, and Connect starts the sign-in under the handle it suggested.

interface AppConnectionsRead {
  data?: AppConnections;
  isPending: boolean;
  isError: boolean;
  error: DescribedError | null;
  isFetching: boolean;
  refetch: () => void;
}

export interface AppConnectionsSectionProps {
  read: AppConnectionsRead;
  gate: Permission;
  now: number;
  appName: (app: string) => string;
  /** The ref with an action in flight (test or re-authorize), if one is. */
  busy: { ref: string; action: "test" | "reauthorize" } | null;
  rowErrors: Record<string, { title: string; error: DescribedError }>;
  onConnect: () => void;
  onConnectRequest: (request: StudioConnectionRequest) => void;
  onTest: (connection: StudioSecretMetadata) => void;
  onReauthorize: (connection: StudioSecretMetadata) => void;
  onDelete: (connection: StudioSecretMetadata) => void;
}

export function AppConnectionsSection(props: AppConnectionsSectionProps) {
  const { read, gate, appName, onConnect, onConnectRequest } = props;
  const copy = CONNECTIONS_COPY.apps;
  const connections = read.data?.connections ?? [];
  const requests = read.data?.requests ?? [];

  let body;
  if (read.isPending) {
    body = (
      <div className="rounded-md elev-sunk p-1">
        <Loading label={CONNECTIONS_COPY.loading.apps}>
          <Skeleton shape="row-two-line" className="w-full" />
        </Loading>
      </div>
    );
  } else if (read.isError) {
    body = (
      <div className="rounded-md elev-sunk px-4 py-6">
        <ErrorState
          sentence={read.error?.text ?? ""}
          onRetry={read.refetch}
          retrying={read.isFetching}
          {...(read.error?.details ? { details: read.error.details } : {})}
        />
      </div>
    );
  } else if (connections.length === 0 && requests.length === 0) {
    body = gate.allowed ? (
      <div className="rounded-md elev-sunk">
        <EmptyState title={copy.emptyTitle} body={copy.emptyBody} action={{ label: copy.connect, icon: PlugsConnectedIcon, onClick: onConnect }} />
      </div>
    ) : (
      <p className="type-body text-text-secondary">{copy.emptyViewer}</p>
    );
  } else {
    body = (
      <ul aria-label={copy.heading} className="flex min-w-0 flex-col divide-y divide-border-1 rounded-md elev-sunk">
        {requests.map((request) => (
          <li
            key={request.requestId}
            data-testid={`connection-request-${request.requestId}`}
            className="flex min-w-0 items-start justify-between gap-4 px-4 py-3"
          >
            <div className="flex min-w-0 flex-col gap-1">
              <div className="flex min-w-0 items-center gap-2">
                <RobotIcon size={16} aria-hidden="true" className="shrink-0 text-text-muted" />
                <span className="truncate type-body text-text-primary">{copy.requestTitle(requesterName(request.requestedBy), appName(request.app))}</span>
              </div>
              {request.reason ? <p className="type-caption text-text-secondary">{request.reason}</p> : null}
            </div>
            {gate.allowed ? (
              <Button
                size="dense"
                data-testid={`connection-request-connect-${request.requestId}`}
                icon={PlugsConnectedIcon}
                onClick={() => onConnectRequest(request)}
              >
                {copy.requestConnect(appName(request.app))}
              </Button>
            ) : null}
          </li>
        ))}
        {connections.map((connection) => (
          <ConnectionRow key={connection.ref} connection={connection} {...props} />
        ))}
      </ul>
    );
  }

  return (
    <section aria-labelledby="connections-apps-heading" data-testid="app-connections" className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 items-start justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-1">
          <h2 id="connections-apps-heading" className="type-h2 text-text-primary">
            {copy.heading}
          </h2>
          <p className="type-body text-text-secondary">{copy.intro}</p>
        </div>
        {gate.allowed && !read.isError ? (
          <Button data-testid="connect-app-button" icon={PlusIcon} onClick={onConnect}>
            {copy.connect}
          </Button>
        ) : null}
      </div>
      {body}
    </section>
  );
}

function ConnectionRow({
  connection,
  gate,
  now,
  appName,
  busy,
  rowErrors,
  onTest,
  onReauthorize,
  onDelete,
}: AppConnectionsSectionProps & { connection: StudioSecretMetadata }) {
  const copy = CONNECTIONS_COPY.apps;
  const face: Face = connection.saveAgain ? { status: "warn", word: STATUS_WORDS.saveAgain } : secretFace(connection.status);
  const app = connection.app || connection.appOrBrick || connection.ref;
  const checked = relativeAge(connection.lastCheckedAt, now);
  const failure = rowErrors[connection.ref];
  return (
    <li data-testid={`app-connection-row-${connection.ref}`} className="flex min-w-0 flex-col gap-3 px-4 py-3">
      <div className="flex min-w-0 items-start justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex min-w-0 items-center gap-2">
            <PlugsConnectedIcon size={16} aria-hidden="true" className="shrink-0 text-text-muted" />
            <span className="truncate type-body text-text-primary">{appName(app)}</span>
            <span className="truncate type-mono text-text-secondary">{connection.ref}</span>
            <span data-testid={`app-connection-status-${connection.ref}`} className="flex shrink-0">
              <Tag status={face.status}>{face.word}</Tag>
            </span>
          </div>
          <p className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 type-caption text-text-secondary">
            {connection.scopes && connection.scopes.length > 0 ? <span className="type-mono">{connection.scopes.join(" ")}</span> : null}
            {checked ? <span className="tabular-nums">{CONNECTIONS_COPY.checked(checked)}</span> : null}
          </p>
          {connection.saveAgain ? (
            <p data-testid={`app-connection-save-again-${connection.ref}`} className="type-caption text-text-secondary">
              {CONNECTIONS_COPY.saveAgain(connection.saveAgain)}
            </p>
          ) : null}
        </div>
        {gate.allowed ? (
          <div className="flex shrink-0 items-center gap-2">
            <Button
              size="dense"
              data-testid={`app-connection-test-${connection.ref}`}
              icon={PulseIcon}
              loading={busy?.ref === connection.ref && busy.action === "test"}
              onClick={() => onTest(connection)}
            >
              {copy.test}
            </Button>
            <Button
              size="dense"
              data-testid={`app-connection-reauthorize-${connection.ref}`}
              icon={ArrowsClockwiseIcon}
              loading={busy?.ref === connection.ref && busy.action === "reauthorize"}
              onClick={() => onReauthorize(connection)}
            >
              {copy.reauthorize}
            </Button>
            <Button size="dense" variant="ghost" data-testid={`app-connection-delete-${connection.ref}`} icon={TrashIcon} onClick={() => onDelete(connection)}>
              {copy.delete}
            </Button>
          </div>
        ) : null}
      </div>
      {failure ? (
        <div role="alert" data-testid={`app-connection-error-${connection.ref}`}>
          <Callout variant="danger" title={failure.title} {...(failure.error.details ? { details: failure.error.details } : {})}>
            {failure.error.text}
          </Callout>
        </div>
      ) : null}
    </li>
  );
}
