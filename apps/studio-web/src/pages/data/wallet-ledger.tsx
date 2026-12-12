import { CoinsIcon, LockSimpleIcon } from "@phosphor-icons/react";
import { useEffect } from "react";
import type { MouseEvent } from "react";
import { isDataStoreNotConfiguredError } from "../../api.ts";
import type { WorkspaceLedgerEntryPayload } from "../../api.ts";
import { RECORDS_COPY, WALLET_LEDGER_COPY } from "../../copy/data.ts";
import { describeError } from "../../copy/errors.ts";
import { useRecordWorkspaces } from "../../data/records.ts";
import { LEDGER_WINDOW, formatCreditChange, formatCredits, useWalletLedger } from "../../data/wallet-ledger.ts";
import { DEFAULT_LOGS_FILTERS, DEFAULT_VIEW, hrefForState } from "../../navigation.ts";
import type { StudioView } from "../../navigation.ts";
import { getActiveOrg, useStudioStore } from "../../store.ts";
import { ErrorState } from "../../ui/error-state.tsx";
import { FOCUS_RING, HOVER_MOTION, cn } from "../../ui/lib/utils.ts";
import { Select } from "../../ui/select.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { Table } from "../../ui/table.tsx";
import type { TableColumn } from "../../ui/table.tsx";
import { WALLET_BRICK } from "./tables.ts";

// Story 10.11 (EXPERIENCE.md Data, State Patterns; AD-7, AD-10; R11, R13): the wallet ledger under "System ledgers".
// The environment and workspace wells (the URL's `env` and `ws`, shared with Records), the lock and its reason, the
// balance, the 30-day net change and this period's usage, then the journal in the ui Table, each entry linking to the run
// behind it (its replay URL, story 9.8) and to the run's logs in Monitor (story 11.9: Monitor's Logs tab filtered to the
// run; Monitor's Runs tab has no run filter). It is read-only in every environment and for every role: the page offers no
// write, and the data browser refuses one (LEDGER_IMMUTABLE_READ_ONLY).

const ENVIRONMENTS: StudioView["environment"][] = ["preview", "production", "sandbox"];

// The ui Link's look (component-specs 2) on a plain anchor: the replay is opened through the store, which keeps the
// entry's step, while the href stays the replay's real URL.
const RUN_LINK_CLASS = cn("rounded-xs type-mono text-text-primary underline-offset-4 decoration-border-4 hover:underline", HOVER_MOTION, FOCUS_RING);

const TILE_CLASS = "flex min-w-0 flex-col gap-1 rounded-md p-4 elev-1";

export interface WalletLedgerProps {
  /** Opens a brick on Bricks (the empty journal points to the credit wallet). */
  onOpenBrick: (brickId: string) => void;
}

export function WalletLedger({ onOpenBrick }: WalletLedgerProps) {
  const projectId = useStudioStore((s) => s.activeProjectId ?? s.projectState?.project ?? "");
  const activeProjectId = useStudioStore((s) => s.activeProjectId);
  const orgs = useStudioStore((s) => s.orgs);
  const activeOrgId = useStudioStore((s) => s.activeOrgId);
  const view = useStudioStore((s) => s.view);
  const setView = useStudioStore((s) => s.setView);
  const startRunReplay = useStudioStore((s) => s.startRunReplay);
  const activeProposalId = useStudioStore((s) => s.activeProposalId);
  const requestedProposalId = useStudioStore((s) => s.requestedProposalId);
  const openRunInMonitor = useStudioStore((s) => s.openRunInMonitor);
  const environment = view.environment;
  const selectedWorkspace = view.browserWorkspace;
  const orgId = getActiveOrg({ orgs, activeOrgId })?.id;
  // The data routes take Preview or Production; a sandbox is the project's preview target, so it reads Preview.
  const env = environment === "production" ? "production" : "preview";

  // The workspace is the URL's `ws`; a workspace this environment lacks falls back to the first one, with a replace.
  const workspacesQuery = useRecordWorkspaces(projectId, env, orgId);
  const workspaces = workspacesQuery.data;
  const workspace = workspaces ? (workspaces.includes(selectedWorkspace) ? selectedWorkspace : (workspaces[0] ?? "ws_default")) : selectedWorkspace;
  useEffect(() => {
    if (workspaces && workspace !== selectedWorkspace) setView({ browserWorkspace: workspace }, { replace: true });
  }, [workspaces, workspace, selectedWorkspace, setView]);

  const ledgerQuery = useWalletLedger(projectId, env, orgId, workspaces ? workspace : "");
  const ledger = ledgerQuery.data;

  const unreachable = [workspacesQuery.error, ledgerQuery.error].some((error) => isDataStoreNotConfiguredError(error));
  const loadError = unreachable ? null : (workspacesQuery.error ?? ledgerQuery.error);
  const described = loadError ? describeError(loadError) : null;
  const loading = !loadError && !unreachable && (workspacesQuery.isPending || ledgerQuery.isPending);

  // The replay's own URL (story 9.8), so the link can be opened in a new tab or copied; a plain click replays the run
  // here, on the entry's step. Built from the default view (only the environment and the run), so nothing of this page
  // or of another page's filters rides along. The step is not in the href: the replay URL names a step only under its
  // workflow's path (`/workflows/<workflow>?run=&step=`), and a journal entry knows the run and the step, not the
  // workflow; the replay opens on the run's failed or last step, and the click passes the entry's step.
  const replayHref = (runId: string): string =>
    hrefForState({
      activeOrgId,
      orgs,
      activeProjectId,
      activeNav: "workflows",
      selection: null,
      activeWorkflowId: null,
      runHistoryDrawerOpen: false,
      activeProposalId: null,
      requestedProposalId: null,
      view: { ...DEFAULT_VIEW, environment: view.environment, replayRun: runId },
    }) ?? "#";
  // Story 11.9: the run's logs in Monitor (its Logs tab filtered to the run, as the replay's Open in Monitor opens), as
  // a real URL too; it keeps the environment the runs are read in and the suggested change under review. A plain click
  // goes through the store, as the replay link does.
  const logsHref = (runId: string): string =>
    hrefForState({
      activeOrgId,
      orgs,
      activeProjectId,
      activeNav: "monitor",
      selection: null,
      activeWorkflowId: null,
      runHistoryDrawerOpen: false,
      activeProposalId,
      requestedProposalId,
      view: { ...DEFAULT_VIEW, environment: env, monitorTab: "logs", monitorLogs: { ...DEFAULT_LOGS_FILTERS, runId } },
    }) ?? "#";
  const openLogs = (event: MouseEvent<HTMLAnchorElement>, runId: string) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    openRunInMonitor({ runId });
  };
  const openRun = (event: MouseEvent<HTMLAnchorElement>, entry: WorkspaceLedgerEntryPayload) => {
    if (!entry.runId || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    void startRunReplay(entry.runId, env, entry.nodeId ?? null);
  };

  const unit = ledger?.wallet?.currencyOrUnit ?? "credits";
  const entries = ledger?.journalEntries ?? [];
  const total = Math.max(ledger?.totalCount ?? 0, entries.length);
  const usage = ledger?.usageSummary ?? [];
  // The last 30 days (story 10.11's fields); an older data browser sends only an all-time sum, which is not shown as
  // the last 30 days.
  const wallet = ledger?.wallet;
  const recent =
    wallet && typeof wallet.netChangeLast30Days === "number" && typeof wallet.entriesLast30Days === "number"
      ? { credits: wallet.netChangeLast30Days, milli: wallet.netChangeLast30DaysMilli, entries: wallet.entriesLast30Days }
      : null;

  const columns: TableColumn<WorkspaceLedgerEntryPayload>[] = [
    { id: "when", header: WALLET_LEDGER_COPY.columns.when, kind: "mono", value: (e) => e.createdAt },
    {
      id: "change",
      header: WALLET_LEDGER_COPY.columns.change,
      kind: "number",
      type: unit,
      value: (e) => (typeof e.deltaMilli === "number" ? e.deltaMilli / 1000 : e.delta),
      cell: (e) => <span data-testid={`wallet-ledger-change-${e.entryId}`}>{formatCreditChange(e.delta, e.deltaMilli)}</span>,
    },
    {
      id: "balanceAfter",
      header: WALLET_LEDGER_COPY.columns.balanceAfter,
      kind: "number",
      type: unit,
      value: (e) => (typeof e.balanceAfterMilli === "number" ? e.balanceAfterMilli / 1000 : e.balanceAfter),
      cell: (e) => <span data-testid={`wallet-ledger-balance-${e.entryId}`}>{formatCredits(e.balanceAfter, e.balanceAfterMilli)}</span>,
    },
    { id: "reason", header: WALLET_LEDGER_COPY.columns.reason, value: (e) => e.reason },
    { id: "key", header: WALLET_LEDGER_COPY.columns.key, kind: "mono", value: (e) => e.idempotencyKey ?? null },
    {
      id: "run",
      header: WALLET_LEDGER_COPY.columns.run,
      kind: "mono",
      value: (e) => e.runId ?? null,
      cell: (e) =>
        e.runId ? (
          // The run id gives way (truncated, whole in its title and its link's name) so the Logs link always shows.
          <span className="flex min-w-0 items-baseline gap-3">
            <a
              href={replayHref(e.runId)}
              title={e.runId}
              data-testid={`wallet-ledger-run-${e.entryId}`}
              className={cn(RUN_LINK_CLASS, "min-w-0 truncate")}
              onClick={(event) => openRun(event, e)}
            >
              {/* The visible run id is part of the link's name (WCAG 2.5.3), after what the link does. */}
              <span className="sr-only">{WALLET_LEDGER_COPY.openRun}</span> {e.runId}
              {e.nodeId ? (
                <>
                  {" "}
                  <span aria-hidden="true" className="text-text-muted">
                    ·
                  </span>{" "}
                  <span className="sr-only">{WALLET_LEDGER_COPY.atStep}</span> <span className="text-text-muted">{e.nodeId}</span>
                </>
              ) : null}
            </a>
            <a
              href={logsHref(e.runId)}
              aria-label={WALLET_LEDGER_COPY.runLogsLabel(e.runId)}
              data-testid={`wallet-ledger-run-logs-${e.entryId}`}
              className={cn(RUN_LINK_CLASS, "shrink-0 type-body")}
              onClick={(event) => {
                if (e.runId) openLogs(event, e.runId);
              }}
            >
              {WALLET_LEDGER_COPY.runLogs}
            </a>
          </span>
        ) : (
          <span className="text-text-muted">
            <span aria-hidden="true">—</span>
            <span className="sr-only">{WALLET_LEDGER_COPY.noRun}</span>
          </span>
        ),
    },
  ];

  const envOptions = ENVIRONMENTS.map((id) => ({ value: id, label: RECORDS_COPY.envNames[id] }));
  const workspaceOptions = (workspaces ?? []).map((ws) => ({ value: ws, label: ws }));

  let body;
  if (unreachable) {
    body = (
      <div data-testid="wallet-ledger-no-data-store" className="flex min-w-0 flex-col gap-2 rounded-md p-4 elev-1">
        <p className="type-label text-text-primary">{WALLET_LEDGER_COPY.noDataStoreTitle}</p>
        <p className="type-body text-text-secondary">
          {env === "production" ? WALLET_LEDGER_COPY.noDataStoreProduction : WALLET_LEDGER_COPY.noDataStorePreview}
        </p>
      </div>
    );
  } else if (described) {
    body = (
      <div role="alert" data-testid="wallet-ledger-error" className="rounded-md p-4 elev-1">
        <ErrorState
          sentence={`${WALLET_LEDGER_COPY.failed} ${described.text}`}
          {...(described.details ? { details: described.details } : {})}
          retrying={workspacesQuery.isFetching || ledgerQuery.isFetching}
          onRetry={() => void (workspacesQuery.error ? workspacesQuery.refetch() : ledgerQuery.refetch())}
        />
      </div>
    );
  } else {
    body = (
      <>
        {ledger ? (
          <dl data-testid="wallet-ledger-summary" aria-label={WALLET_LEDGER_COPY.summaryLabel} className="grid min-w-0 grid-cols-3 gap-4">
            <div data-testid="wallet-ledger-balance" className={TILE_CLASS}>
              <dt className="type-caption text-text-secondary">{WALLET_LEDGER_COPY.balance}</dt>
              <dd className="flex min-w-0 items-baseline gap-1.5">
                <span data-testid="wallet-ledger-balance-value" className="type-mono-stat text-text-primary">
                  {formatCredits(ledger.wallet?.balance ?? 0, ledger.wallet?.balanceMilli)}
                </span>
                <span className="type-caption text-text-secondary">{unit}</span>
              </dd>
              {ledger.wallet?.updatedAt ? <dd className="type-caption text-text-muted">{WALLET_LEDGER_COPY.updated(ledger.wallet.updatedAt)}</dd> : null}
            </div>
            <div data-testid="wallet-ledger-net-change" className={TILE_CLASS}>
              <dt className="type-caption text-text-secondary">{WALLET_LEDGER_COPY.netChange}</dt>
              <dd className="flex min-w-0 items-baseline gap-1.5">
                <span data-testid="wallet-ledger-net-change-value" className="type-mono-stat text-text-primary">
                  {recent ? formatCreditChange(recent.credits, recent.milli) : <span aria-hidden="true">—</span>}
                </span>
                {recent ? <span className="type-caption text-text-secondary">{unit}</span> : null}
              </dd>
              <dd className="type-caption text-text-muted">{recent ? WALLET_LEDGER_COPY.entries(recent.entries) : WALLET_LEDGER_COPY.netChangeUnknown}</dd>
            </div>
            <div data-testid="wallet-ledger-usage" className={TILE_CLASS}>
              <dt className="type-caption text-text-secondary">{WALLET_LEDGER_COPY.usage}</dt>
              {usage.length === 0 ? (
                <dd className="type-body text-text-secondary">{WALLET_LEDGER_COPY.noUsage}</dd>
              ) : (
                usage.map((u) => (
                  <dd
                    key={`${u.metricKey}-${u.periodStart}`}
                    data-testid={`wallet-ledger-usage-${u.metricKey}`}
                    className="flex min-w-0 items-baseline justify-between gap-3"
                  >
                    <span className="truncate type-mono text-text-secondary">{u.metricKey}</span>
                    <span className="type-body text-text-primary tabular-nums">{u.totalQuantity}</span>
                  </dd>
                ))
              )}
            </div>
          </dl>
        ) : (
          <Loading label={WALLET_LEDGER_COPY.loading} className="grid min-w-0 grid-cols-3 gap-4">
            {[0, 1, 2].map((i) => (
              <span key={i} className={TILE_CLASS}>
                <Skeleton shape="text" className="w-1/2" />
                <Skeleton shape="title" className="w-2/3" />
              </span>
            ))}
          </Loading>
        )}
        <Table
          label={WALLET_LEDGER_COPY.journal}
          columns={columns}
          rows={entries}
          rowId={(e) => e.entryId}
          rowLabel={(e) => WALLET_LEDGER_COPY.entryLabel(e.entryId)}
          loading={loading}
          empty={{
            title: WALLET_LEDGER_COPY.emptyTitle,
            body: WALLET_LEDGER_COPY.emptyBody,
            action: { label: WALLET_LEDGER_COPY.emptyAction, icon: CoinsIcon, onClick: () => onOpenBrick(WALLET_BRICK) },
          }}
        />
        {total > entries.length && entries.length >= LEDGER_WINDOW ? (
          <p data-testid="wallet-ledger-newest" className="type-caption text-text-secondary tabular-nums">
            {WALLET_LEDGER_COPY.newest(entries.length, total)}
          </p>
        ) : null}
      </>
    );
  }

  return (
    <div data-testid="wallet-ledger-view" data-env={env} data-read-only="" className="flex min-w-0 flex-col gap-4">
      <div data-testid="wallet-ledger-wells" className="flex min-w-0 flex-wrap items-center gap-2">
        <div data-testid="wallet-ledger-env" data-env={environment} className="w-40">
          <Select
            aria-label={RECORDS_COPY.envLabel}
            options={envOptions}
            value={environment}
            onValueChange={(next) => {
              if (next && next !== environment) setView({ environment: next as StudioView["environment"] });
            }}
          />
        </div>
        <div data-testid="wallet-ledger-workspace" data-workspace={workspace} className="w-56">
          <Select
            aria-label={RECORDS_COPY.workspaceLabel}
            options={workspaceOptions}
            value={workspaces && workspaces.length > 0 ? workspace : null}
            placeholder={RECORDS_COPY.workspaceNone}
            loading={workspacesQuery.isPending && !unreachable}
            onValueChange={(next) => {
              if (next && next !== workspace) setView({ browserWorkspace: next });
            }}
          />
        </div>
      </div>
      <p data-testid="wallet-ledger-lock" className="flex min-w-0 items-start gap-1.5 type-caption text-text-secondary">
        <LockSimpleIcon size={16} aria-hidden="true" className="mt-0.5 shrink-0" />
        <span className="sr-only">{WALLET_LEDGER_COPY.readOnly}</span>
        <span>{WALLET_LEDGER_COPY.lock}</span>
      </p>
      {body}
    </div>
  );
}
