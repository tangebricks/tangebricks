import { ArrowClockwiseIcon, KeyIcon, TrashIcon } from "@phosphor-icons/react";
import type { ConnectedProjectGroupTraffic, ConnectedProjectSummary, ConnectedProjectTimelineEntry } from "../../api.ts";
import { CONNECTED_COPY, STATUS_ERROR_TEXT, TRAFFIC_ERROR_TEXT } from "../../copy/connected.ts";
import { describeError } from "../../copy/errors.ts";
import { useConnectedOverview } from "../../data/connected.ts";
import { CONNECTED_WINDOWS } from "../../navigation.ts";
import type { ConnectedWindow } from "../../navigation.ts";
import { useStudioStore } from "../../store.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { ErrorState } from "../../ui/error-state.tsx";
import { ChipGroup, FilterChip } from "../../ui/filter-chip.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { Table } from "../../ui/table.tsx";
import type { TableColumn } from "../../ui/table.tsx";
import { Tag } from "../../ui/tag.tsx";
import { percent, shadowText, stateTag, stateText } from "./connected-face.ts";

// Story 11.19 (story 2.14 behaviour): the selected app. Its facts, then (for those who may manage connections) the
// migration timeline in a traffic window (24 hours, 7 days or 30 days, in the URL): the bricks it reports, the status
// and traffic errors in plain words, and one row per route group with its state and since when, its shadow comparison,
// its traffic share, and brick versus app error rates. Replace key or token and Remove sit in the header. Anyone else
// sees why, and no overview loads.

interface TimelineRow {
  entry: ConnectedProjectTimelineEntry;
  traffic: ConnectedProjectGroupTraffic | undefined;
}

function totalOf(row: TimelineRow): number {
  const h = row.traffic?.handlers;
  return h ? h.app.total + h.brick.total + h.shadow.total : 0;
}

const COLUMNS: TableColumn<TimelineRow>[] = [
  { id: "group", header: CONNECTED_COPY.columns.group, kind: "mono", value: (row) => row.entry.group },
  {
    id: "state",
    header: CONNECTED_COPY.columns.state,
    value: (row) => stateText(row.entry),
    cell: (row) => {
      const tag = stateTag(row.entry.state);
      const shadow = shadowText(row.entry.shadow);
      return (
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span data-testid={`connected-state-${row.entry.group}`}>
              <Tag status={tag.status}>{tag.word}</Tag>
            </span>
            <span data-testid={`connected-since-${row.entry.group}`} className="type-body text-text-secondary">
              {stateText(row.entry)}
            </span>
          </div>
          {shadow ? (
            <span data-testid={`connected-shadow-${row.entry.group}`} className="type-caption text-text-secondary">
              Shadow comparison: {shadow}
            </span>
          ) : null}
        </div>
      );
    },
  },
  {
    id: "share",
    header: CONNECTED_COPY.columns.share,
    kind: "number",
    value: (row) => (row.traffic ? row.traffic.handlers.brick.total / Math.max(totalOf(row), 1) : null),
    cell: (row) => {
      const h = row.traffic?.handlers;
      const total = totalOf(row);
      return (
        <div data-testid={`connected-share-${row.entry.group}`} className="flex min-w-0 flex-col gap-1">
          {h ? (
            <>
              <span>
                brick {percent(h.brick.total, total)} · shadow {percent(h.shadow.total, total)} · app {percent(h.app.total, total)}
              </span>
              <span className="type-caption text-text-secondary">{CONNECTED_COPY.requests(total)}</span>
            </>
          ) : (
            "—"
          )}
        </div>
      );
    },
  },
  {
    id: "errors",
    header: CONNECTED_COPY.columns.errors,
    kind: "number",
    value: (row) => (row.traffic ? row.traffic.handlers.brick.errors / Math.max(row.traffic.handlers.brick.total, 1) : null),
    cell: (row) => {
      const h = row.traffic?.handlers;
      return h ? (
        <div className="flex min-w-0 flex-col gap-1">
          <span data-testid={`connected-errors-brick-${row.entry.group}`}>brick {percent(h.brick.errors, h.brick.total)}</span>
          <span data-testid={`connected-errors-app-${row.entry.group}`}>app {percent(h.app.errors + h.shadow.errors, h.app.total + h.shadow.total)}</span>
        </div>
      ) : (
        "—"
      );
    },
  },
];

export interface AppDetailProps {
  orgId: string;
  app: ConnectedProjectSummary;
  window: ConnectedWindow;
  onWindowChange: (window: ConnectedWindow) => void;
  canConnect: boolean;
  deniedReason: string | null;
  onReplace: () => void;
  onRemove: () => void;
  removing: boolean;
}

export function AppDetail({ orgId, app, window, onWindowChange, canConnect, deniedReason, onReplace, onRemove, removing }: AppDetailProps) {
  const catalog = useStudioStore((s) => s.catalog);
  const selectItem = useStudioStore((s) => s.selectItem);
  const query = useConnectedOverview(orgId, app.id, window, canConnect);
  const data = query.data;
  const trafficGroups = data && !("error" in data.traffic) ? data.traffic.groups : [];

  const facts = (
    <dl className="grid min-w-0 grid-cols-2 gap-x-6 gap-y-2">
      {[
        [CONNECTED_COPY.facts.baseUrl, app.baseUrl],
        [CONNECTED_COPY.facts.dataset, app.dataset],
        [CONNECTED_COPY.facts.key, app.statusKeyHint],
      ].map(([term, value]) => (
        <div key={term} className="flex min-w-0 flex-col gap-0.5">
          <dt className="type-caption text-text-secondary">{term}</dt>
          <dd className="truncate type-mono text-text-primary">{value}</dd>
        </div>
      ))}
    </dl>
  );

  return (
    <div data-testid="connected-detail" data-app={app.id} className="flex min-w-0 flex-col gap-4">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
        <h2 className="min-w-0 truncate type-h2 text-text-primary">{app.name}</h2>
        {canConnect ? (
          <div role="group" aria-label={CONNECTED_COPY.actionsLabel(app.name)} className="flex flex-wrap items-center gap-2">
            <Button icon={KeyIcon} data-testid={`connected-replace-${app.id}`} onClick={onReplace}>
              {CONNECTED_COPY.replace}
            </Button>
            <Button variant="ghost" icon={TrashIcon} data-testid={`connected-remove-${app.id}`} loading={removing} onClick={onRemove}>
              {CONNECTED_COPY.remove}
            </Button>
          </div>
        ) : null}
      </div>
      {facts}
      {!canConnect ? (
        <div data-testid="connected-overview-forbidden">
          <Callout variant="info" title={CONNECTED_COPY.readOnlyTitle}>
            {deniedReason ?? ""}
          </Callout>
        </div>
      ) : (
        <section aria-label={CONNECTED_COPY.timelineHeading(app.name)} data-testid="connected-overview" className="flex min-w-0 flex-col gap-4">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
            <h3 className="type-label text-text-primary">{CONNECTED_COPY.timelineHeading(app.name)}</h3>
            <div className="flex flex-wrap items-center gap-2">
              <ChipGroup label={CONNECTED_COPY.windowLabel}>
                {CONNECTED_WINDOWS.map((w) => (
                  <FilterChip
                    key={w}
                    pressed={window === w}
                    data-testid={`connected-window-${w}`}

                    onClick={() => onWindowChange(w)}
                  >
                    {w}
                  </FilterChip>
                ))}
              </ChipGroup>
              <Button size="dense" icon={ArrowClockwiseIcon} data-testid="connected-refresh" loading={query.isFetching} onClick={() => void query.refetch()}>
                {query.isFetching ? CONNECTED_COPY.refreshing : CONNECTED_COPY.refresh}
              </Button>
            </div>
          </div>

          {query.isError ? (
            <div data-testid="connected-overview-error" className="rounded-md p-4 elev-1">
              <ErrorState
                sentence={describeError(query.error).text}
                onRetry={() => void query.refetch()}
                retrying={query.isFetching}
                {...(describeError(query.error).details ? { details: describeError(query.error).details ?? undefined } : {})}
              />
            </div>
          ) : null}
          {query.isPending ? (
            <div data-testid="connected-overview-loading">
              <Loading label={CONNECTED_COPY.overviewLoading}>
                <div className="flex min-w-0 flex-col gap-3">
                  <Skeleton className="h-row-height w-full" />
                  <Skeleton className="h-row-height w-full" />
                </div>
              </Loading>
            </div>
          ) : null}

          {data ? (
            <>
              {"error" in data.status ? (
                <div role="alert" data-testid="connected-status-error">
                  <Callout variant="warn" title={CONNECTED_COPY.statusUnreadable}>
                    {STATUS_ERROR_TEXT[data.status.error] ?? CONNECTED_COPY.statusFallback(data.status.error)}
                  </Callout>
                </div>
              ) : (
                <div data-testid="connected-bricks" className="flex min-w-0 flex-wrap items-center gap-2 type-body text-text-secondary">
                  <span className="type-label text-text-primary">{CONNECTED_COPY.bricksInUse}:</span>
                  {data.status.bricks.length === 0 ? (
                    <span>{CONNECTED_COPY.noBricks}</span>
                  ) : (
                    <ul className="flex min-w-0 flex-wrap items-center gap-2">
                      {data.status.bricks.map((b) => (
                        <li key={b.id}>
                          {catalog[b.id] ? (
                            <Button
                              size="dense"
                              variant="ghost"
                              data-testid={`connected-brick-link-${b.id}`}
                              onClick={() => selectItem({ kind: "brick", id: b.id }, "bricks")}
                            >
                              {b.id}@{b.version}
                            </Button>
                          ) : (
                            <span data-testid={`connected-brick-${b.id}`} className="type-mono text-text-primary">
                              {b.id}@{b.version}
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
              {"error" in data.traffic ? (
                <div role="alert" data-testid="connected-traffic-error">
                  <Callout variant="warn" title={CONNECTED_COPY.trafficUnreadable}>
                    {TRAFFIC_ERROR_TEXT[data.traffic.error] ?? CONNECTED_COPY.trafficFallback(data.traffic.error)}
                  </Callout>
                </div>
              ) : null}
              <div data-testid={data.timeline.length === 0 ? "connected-timeline-empty" : "connected-timeline"}>
                <Table
                  label={CONNECTED_COPY.timelineLabel(app.name, data.window)}
                  columns={COLUMNS}
                  rows={data.timeline.map((entry) => ({ entry, traffic: trafficGroups.find((g) => g.group === entry.group) }))}
                  rowId={(row) => row.entry.group}
                  rowLabel={(row) => `group ${row.entry.group}`}
                  empty={{
                    title: CONNECTED_COPY.timelineEmptyTitle,
                    body: CONNECTED_COPY.timelineEmptyBody,
                    action: { label: CONNECTED_COPY.refresh, icon: ArrowClockwiseIcon, onClick: () => void query.refetch() },
                  }}
                />
              </div>
            </>
          ) : null}
        </section>
      )}
    </div>
  );
}

/** The detail when nothing, or an app that is gone, is selected. */
export function NoAppSelected({ gone }: { gone: boolean }) {
  return gone ? (
    <div data-testid="connected-gone">
      <Callout variant="info" title={CONNECTED_COPY.goneTitle}>
        {CONNECTED_COPY.goneBody}
      </Callout>
    </div>
  ) : (
    <p data-testid="connected-no-selection" className="rounded-md elev-sunk px-4 py-6 type-body text-text-secondary">
      {CONNECTED_COPY.pickBody}
    </p>
  );
}
