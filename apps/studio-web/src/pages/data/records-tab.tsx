import { CaretLeftIcon, CaretRightIcon, FunnelSimpleIcon, LockSimpleIcon, PencilSimpleIcon, PlusIcon, PuzzlePieceIcon, TrashIcon } from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { isDataStoreNotConfiguredError } from "../../api.ts";
import type { DataBrowserColumnPayload } from "../../api.ts";
import { DATA_COPY, RECORDS_COPY } from "../../copy/data.ts";
import { describeError } from "../../copy/errors.ts";
import { useCan } from "../../data/permissions.ts";
import {
  RECORDS_WINDOW,
  StaleProjectError,
  readRecord,
  useRecordAudit,
  useRecordTables,
  useRecordWorkspaces,
  useRecords,
  useWriteRecord,
} from "../../data/records.ts";
import type { RecordFilter, RecordFilterOp, RecordWrite, RecordsEnv } from "../../data/records.ts";
import type { StudioView } from "../../navigation.ts";
import { canvasLock, getActiveOrg, useStudioStore } from "../../store.ts";
import type { EntityDefinition } from "../../types.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { ConfirmDialog } from "../../ui/dialog.tsx";
import { Input } from "../../ui/input.tsx";
import { Select } from "../../ui/select.tsx";
import { Table } from "../../ui/table.tsx";
import type { TableAction, TableColumn } from "../../ui/table.tsx";
import { AuditTrailSheet, LatestAudit } from "./audit-trail.tsx";
import { RecordSheet, asText, isNumericColumn } from "./record-sheet.tsx";
import type { RecordRow, RecordSave, RecordSheetMode } from "./record-sheet.tsx";
import { recordsLockReason } from "./records-lock.ts";
import type { DataTableEntry } from "./tables.ts";

// Story 10.8 (EXPERIENCE.md Data, Records; component-specs 10; AD-7, AD-10, AD-13; R8, R13): a data table's records.
// Environment, workspace and filter wells; the ui Table with a sticky header showing each column's type, 25 per page;
// Add record and Edit record in a sheet whose Save asks a confirm; the latest audited change and "Audit trail". In
// Production, for a viewer, for a brick's table, and while a replay or a comparison is on screen the grid is read-only
// with a lock and the reason (records-lock.ts decides, with the store's canvasLock). The data-browser endpoints and write rules are unchanged.
// Story 10.11: a system ledger's records are read-only in every environment; the grid offers no edit action, no record
// sheet and no audit line (nothing is ever written to a ledger from here), and says why.

const ENVIRONMENTS: StudioView["environment"][] = ["preview", "production", "sandbox"];
const FILTER_OPS: RecordFilterOp[] = ["eq", "contains", "gt", "lt"];

type Failure = { text: string; details: string | null };

/** The column's type in words: the blueprint's field type when the table declares the field, else the SQL type's. */
export function columnType(column: Pick<DataBrowserColumnPayload, "name" | "type">, entity: EntityDefinition | undefined): string {
  const declared = entity?.fields.find((f) => f.name === column.name)?.type;
  if (declared) return declared;
  // D1 reports JSON and BOOLEAN columns as TEXT (and INTEGER), so without a blueprint field they read as text here.
  if (isNumericColumn(column)) return "number";
  return column.type.toUpperCase().includes("BLOB") ? "bytes" : "text";
}

export interface RecordsTabProps {
  table: DataTableEntry;
  entity?: EntityDefinition;
  /** Opens a brick on Bricks: a system ledger's empty state points to the brick that adds its entries. */
  onOpenBrick?: (brickId: string) => void;
}

export function RecordsTab({ table, entity, onOpenBrick }: RecordsTabProps) {
  const projectId = useStudioStore((s) => s.activeProjectId ?? s.projectState?.project ?? "");
  const orgs = useStudioStore((s) => s.orgs);
  const activeOrgId = useStudioStore((s) => s.activeOrgId);
  const userId = useStudioStore((s) => s.user?.id ?? null);
  const environment = useStudioStore((s) => s.view.environment);
  const selectedWorkspace = useStudioStore((s) => s.view.browserWorkspace);
  const setView = useStudioStore((s) => s.setView);
  const canvas = useStudioStore((s) => canvasLock(s));
  const edit = useCan("edit_records");
  const orgId = getActiveOrg({ orgs, activeOrgId })?.id;
  // Studio's data routes take Preview or Production; a sandbox is the project's preview target, so it reads Preview.
  const env: RecordsEnv = environment === "production" ? "production" : "preview";

  // The workspace is the URL's `ws`; a workspace this environment lacks falls back to the first one, with a replace.
  const workspacesQuery = useRecordWorkspaces(projectId, env, orgId);
  const workspaces = workspacesQuery.data;
  const workspace = workspaces ? (workspaces.includes(selectedWorkspace) ? selectedWorkspace : (workspaces[0] ?? "ws_default")) : selectedWorkspace;
  useEffect(() => {
    if (workspaces && workspace !== selectedWorkspace) setView({ browserWorkspace: workspace }, { replace: true });
  }, [workspaces, workspace, selectedWorkspace, setView]);

  const tablesQuery = useRecordTables(projectId, env, workspaces ? workspace : "", orgId);
  const payload = tablesQuery.data?.find((t) => t.name === table.id) ?? null;

  // The filter well: a draft until Apply; it belongs to this table (the tab is mounted per table).
  const [draftFilter, setDraftFilter] = useState<{ col: string; op: RecordFilterOp; val: string }>({ col: "", op: "eq", val: "" });
  const [filter, setFilter] = useState<RecordFilter | null>(null);
  // The window of 100 records the grid pages through; it starts again when what is shown changes.
  const scope = `${env}|${workspace}|${filter?.col ?? ""}|${filter?.op ?? ""}|${filter?.val ?? ""}`;
  const [windowAt, setWindowAt] = useState({ scope, offset: 0 });
  const offset = windowAt.scope === scope ? windowAt.offset : 0;

  const rowsQuery = useRecords(projectId, env, orgId, { table: table.id, workspaceId: workspace, filter, offset }, Boolean(payload));
  const ledgerTable = table.source.kind === "ledger" || Boolean(payload?.isLedger);
  const auditQuery = useRecordAudit(projectId, env, orgId, table.id, workspace, env === "preview" && Boolean(payload) && !ledgerTable);
  const write = useWriteRecord();

  const columns = useMemo(() => {
    const own = payload?.columns ?? [];
    return own.length > 0 ? own : (rowsQuery.data?.columns ?? []);
  }, [payload, rowsQuery.data]);
  const rows: RecordRow[] = rowsQuery.data?.rows ?? [];
  const total = rowsQuery.data?.totalCount ?? 0;

  const tablesKnown = tablesQuery.isSuccess;
  const lock = recordsLockReason({
    ledger: ledgerTable,
    environment,
    edit,
    canvas,
    // Until the tables are known nothing is offered (canWrite below), but the table's own reason waits for them.
    table: tablesKnown ? payload : { category: "entity", readOnly: false },
    brickName: table.source.kind === "brick" || table.source.kind === "ledger" ? table.source.brickName : null,
  });
  const canWrite = lock === null && tablesKnown && Boolean(payload);
  // Why nothing may be written right now: the lock, or the table not known yet.
  const writeReason = lock ?? (canWrite ? null : RECORDS_COPY.lock.loading);
  const busy = write.isPending;
  const busyReason = busy ? RECORDS_COPY.busy : undefined;
  // A record is edited by its id; a table without an id column can't be edited here.
  const hasId = columns.some((c) => c.name === "id");
  const noIdReason = columns.length > 0 && !hasId ? RECORDS_COPY.lock.noId : undefined;

  // What a send checks, read when it is sent (a confirm may have stayed open while the lock, the environment or the
  // workspace changed).
  const current = useRef({ canWrite, writeReason, busy, projectId, env, orgId, workspace });
  current.current = { canWrite, writeReason, busy, projectId, env, orgId, workspace };

  const [sheet, setSheet] = useState<RecordSheetMode | null>(null);
  const [sheetFailure, setSheetFailure] = useState<Failure | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [tabFailure, setTabFailure] = useState<Failure | null>(null);
  const [trailOpen, setTrailOpen] = useState(false);

  // AD-13: the sheet that adds a record asks again where it opens; an existing record opens read-only when locked.
  const openSheet = (mode: RecordSheetMode) => {
    if (mode.kind === "add" && !canWrite) return;
    setSheetFailure(null);
    setTabFailure(null);
    setSheet(mode);
  };

  // Changing the environment or the workspace (a well, the URL, Back) closes an open sheet or confirm: they were for
  // the records shown before.
  const shownScope = `${environment}|${workspace}`;
  const lastScope = useRef(shownScope);
  useEffect(() => {
    if (lastScope.current === shownScope) return;
    lastScope.current = shownScope;
    setSheet(null);
    setDeleting(null);
  }, [shownScope]);

  const send = (change: RecordWrite, onDone: () => void, onFailure: (failure: Failure) => void) => {
    // The send site asks again, with the values of now: the role, the environment, a lock or a running write.
    const now = current.current;
    if (!now.canWrite || now.busy) {
      onFailure({ text: now.busy ? RECORDS_COPY.busy : (now.writeReason ?? RECORDS_COPY.lock.loading), details: null });
      return;
    }
    write.mutate(
      { target: { projectId: now.projectId, env: now.env, orgId: now.orgId, table: table.id, workspaceId: now.workspace }, write: change },
      {
        onSuccess: onDone,
        onError: (error) => {
          if (error instanceof StaleProjectError) return;
          const described = describeError(error);
          onFailure({ text: described.text, details: described.details });
        },
      },
    );
  };

  const saveRecord = (save: RecordSave) => {
    setSheetFailure(null);
    const change: RecordWrite =
      save.operation === "insert" ? { operation: "insert", row: save.row } : { operation: "update", rowId: save.rowId, patch: save.patch };
    send(change, () => setSheet(null), setSheetFailure);
  };

  // The record read again by its id, whatever window or filter is on screen; undefined when the read failed.
  const readLatest = (id: string): Promise<RecordRow | null | undefined> =>
    readRecord({ projectId, env, orgId, table: table.id, workspaceId: workspace }, id).catch(() => undefined);

  const applyFilter = () => {
    const col = draftFilter.col || columns[0]?.name || "";
    setFilter(col && draftFilter.val.trim() !== "" ? { col, op: draftFilter.op, val: draftFilter.val.trim() } : null);
  };
  const clearFilter = () => {
    setDraftFilter({ col: "", op: "eq", val: "" });
    setFilter(null);
  };

  const gridColumns: TableColumn<RecordRow>[] = columns.map((column) => {
    const type = columnType(column, entity);
    const numeric = type === "number" || type === "integer" || isNumericColumn(column);
    return {
      id: column.name,
      header: column.name,
      type,
      kind: column.name === "id" || column.name === "workspace_id" ? "mono" : numeric ? "number" : "text",
      value: (row) => {
        const value = row[column.name];
        if (value === null || value === undefined) return null;
        return typeof value === "number" ? value : asText(value);
      },
    };
  });

  const rowId = (row: RecordRow) => asText(row.id);
  const rowActions = (row: RecordRow): TableAction[] => [
    {
      label: RECORDS_COPY.editRecord,
      icon: PencilSimpleIcon,
      edits: true,
      onSelect: () => openSheet({ kind: "edit", rowId: rowId(row), base: row }),
      disabledReason: noIdReason ?? busyReason,
    },
    {
      label: RECORDS_COPY.deleteRecord,
      icon: TrashIcon,
      edits: true,
      danger: true,
      onSelect: () => {
        if (!canWrite || noIdReason) return;
        setTabFailure(null);
        setDeleting(rowId(row));
      },
      disabledReason: noIdReason ?? busyReason,
    },
  ];

  const unreachable = [rowsQuery.error, tablesQuery.error, workspacesQuery.error].some((error) => isDataStoreNotConfiguredError(error));
  const loadError = unreachable ? null : (workspacesQuery.error ?? tablesQuery.error ?? rowsQuery.error);
  const loading =
    !loadError && !unreachable && (workspacesQuery.isPending || (Boolean(workspaces) && tablesQuery.isPending) || (Boolean(payload) && rowsQuery.isPending));
  const described = loadError ? describeError(loadError) : null;
  const missing = tablesKnown && !payload;

  const envOptions = ENVIRONMENTS.map((id) => ({ value: id, label: RECORDS_COPY.envNames[id] }));
  const workspaceOptions = (workspaces ?? []).map((ws) => ({ value: ws, label: ws }));
  const filterColumns = columns.map((c) => ({ value: c.name, label: c.name }));

  return (
    <div data-testid="records-tab" data-env={env} data-read-only={lock ? "" : undefined} className="flex min-w-0 flex-col gap-4">
      <div data-testid="records-wells" className="flex min-w-0 flex-wrap items-center gap-2">
        <div data-testid="records-env" data-env={environment} className="w-40">
          <Select
            aria-label={RECORDS_COPY.envLabel}
            options={envOptions}
            value={environment}
            onValueChange={(next) => {
              if (next && next !== environment) {
                setSheet(null);
                setView({ environment: next as StudioView["environment"] });
              }
            }}
          />
        </div>
        <div data-testid="records-workspace" data-workspace={workspace} className="w-56">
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
        <form
          data-testid="records-filter"
          aria-label={RECORDS_COPY.filterLabel}
          className="flex min-w-0 flex-1 flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            applyFilter();
          }}
        >
          <FunnelSimpleIcon size={16} aria-hidden="true" className="shrink-0 text-text-muted" />
          <Select
            aria-label={RECORDS_COPY.filterColumn}
            className="w-40"
            options={filterColumns}
            value={draftFilter.col || columns[0]?.name || null}
            onValueChange={(next) => setDraftFilter((prev) => ({ ...prev, col: next ?? "" }))}
          />
          <Select
            aria-label={RECORDS_COPY.filterOp}
            className="w-36"
            options={FILTER_OPS.map((op) => ({ value: op, label: RECORDS_COPY.filterOps[op] }))}
            value={draftFilter.op}
            onValueChange={(next) => setDraftFilter((prev) => ({ ...prev, op: (next as RecordFilterOp | null) ?? "eq" }))}
          />
          <Input
            aria-label={RECORDS_COPY.filterValue}
            placeholder={RECORDS_COPY.filterValuePlaceholder}
            className="w-40"
            value={draftFilter.val}
            onChange={(event) => setDraftFilter((prev) => ({ ...prev, val: event.target.value }))}
          />
          <Button type="submit" variant="secondary">
            {RECORDS_COPY.applyFilter}
          </Button>
          {filter ? (
            <Button variant="ghost" onClick={clearFilter}>
              {RECORDS_COPY.clearFilter}
            </Button>
          ) : null}
        </form>
        {canWrite ? (
          <p data-testid="records-editing-on" className="type-caption text-text-secondary">
            {RECORDS_COPY.editingOn}
          </p>
        ) : null}
      </div>

      {tabFailure ? (
        <div role="alert" data-testid="records-error">
          <Callout variant="danger" title={RECORDS_COPY.sheet.deleteFailedTitle} details={tabFailure.details ?? undefined}>
            {tabFailure.text}
          </Callout>
        </div>
      ) : null}

      {unreachable || missing ? (
        <div data-testid={unreachable ? "records-no-data-store" : "records-not-here"} className="flex min-w-0 flex-col gap-2 rounded-md p-4 elev-1">
          {lock ? <LockLine reason={lock} /> : null}
          {unreachable ? (
            <>
              <p className="type-label text-text-primary">{RECORDS_COPY.noDataStoreTitle}</p>
              <p className="type-body text-text-secondary">{env === "production" ? RECORDS_COPY.noDataStoreProduction : RECORDS_COPY.noDataStorePreview}</p>
            </>
          ) : null}
        </div>
      ) : (
        <>
          <Table
            label={RECORDS_COPY.gridLabel(table.id)}
            columns={gridColumns}
            rows={rows}
            rowId={(row) => rowId(row) || JSON.stringify(row)}
            rowLabel={(row) => RECORDS_COPY.recordLabel(table.id, rowId(row))}
            {...(ledgerTable
              ? {}
              : {
                  onRowClick: (row: RecordRow) => (noIdReason ? undefined : openSheet({ kind: "edit", rowId: rowId(row), base: row })),
                  rowActions,
                  toolbarActions: [
                    { label: RECORDS_COPY.addRecord, icon: PlusIcon, edits: true, onSelect: () => openSheet({ kind: "add" }), disabledReason: busyReason },
                  ],
                })}
            loading={loading}
            {...(described
              ? {
                  error: {
                    sentence: `${RECORDS_COPY.rowsFailed} ${described.text}`,
                    details: described.details ?? undefined,
                    onRetry: () => void rowsQuery.refetch(),
                  },
                }
              : {})}
            empty={
              ledgerTable && !filter
                ? {
                    title: RECORDS_COPY.ledgerEmptyTitle,
                    body: RECORDS_COPY.ledgerEmptyBody(table.source.kind === "ledger" ? table.source.brickName : null),
                    action: {
                      label: DATA_COPY.openBrick,
                      icon: PuzzlePieceIcon,
                      onClick: () => {
                        if (table.source.kind === "ledger") onOpenBrick?.(table.source.brickId);
                      },
                      ...(table.source.kind === "ledger" && onOpenBrick ? {} : { disabledReason: RECORDS_COPY.ledgerNoBrick }),
                    },
                  }
                : filter
                  ? {
                      title: RECORDS_COPY.emptyFilteredTitle,
                      body: RECORDS_COPY.emptyFilteredBody,
                      action: { label: RECORDS_COPY.clearFilter, onClick: clearFilter },
                    }
                  : {
                      title: RECORDS_COPY.emptyTitle,
                      body: RECORDS_COPY.emptyBody,
                      action: {
                        label: RECORDS_COPY.addRecord,
                        icon: PlusIcon,
                        onClick: () => openSheet({ kind: "add" }),
                        ...(busyReason ? { disabledReason: busyReason } : {}),
                      },
                    }
            }
            {...(lock ? { readOnlyReason: lock } : {})}
          />
          {total > RECORDS_WINDOW ? (
            <div data-testid="records-window" className="flex min-w-0 items-center justify-between gap-3">
              <span data-testid="records-window-line" className="type-caption text-text-secondary tabular-nums">
                {RECORDS_COPY.windowLine(offset + 1, offset + rows.length, total)} {RECORDS_COPY.sortedWithin(offset + 1, offset + rows.length)}
              </span>
              <div className="flex items-center gap-2">
                <Button
                  size="dense"
                  icon={CaretLeftIcon}
                  onClick={() => setWindowAt({ scope, offset: Math.max(0, offset - RECORDS_WINDOW) })}
                  disabled={offset === 0}
                  disabledReason={RECORDS_COPY.firstWindow}
                >
                  {RECORDS_COPY.previousWindow}
                </Button>
                <Button
                  size="dense"
                  icon={CaretRightIcon}
                  onClick={() => setWindowAt({ scope, offset: offset + RECORDS_WINDOW })}
                  disabled={offset + RECORDS_WINDOW >= total}
                  disabledReason={RECORDS_COPY.lastWindow}
                >
                  {RECORDS_COPY.nextWindow}
                </Button>
              </div>
            </div>
          ) : null}
        </>
      )}

      {env === "preview" && payload && !ledgerTable ? (
        <LatestAudit entries={auditQuery.data} failed={auditQuery.isError} userId={userId} onOpen={() => setTrailOpen(true)} />
      ) : null}

      {sheet ? (
        <RecordSheet
          key={sheet.kind === "edit" ? `edit:${sheet.rowId}` : "add"}
          mode={sheet}
          table={table.id}
          workspace={workspace}
          columns={columns}
          {...(sheet.kind === "edit" ? { readLatest: () => readLatest(sheet.rowId) } : {})}
          readOnlyReason={writeReason}
          busy={busy}
          saving={busy}
          failure={sheetFailure}
          onSave={saveRecord}
          onClose={() => setSheet(null)}
        />
      ) : null}

      {deleting ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) setDeleting(null);
          }}
          tone="danger"
          objectName={deleting}
          title={RECORDS_COPY.confirm.deleteTitle(deleting)}
          consequence={RECORDS_COPY.confirm.deleteConsequence(deleting, workspace)}
          confirmLabel={RECORDS_COPY.confirm.deleteLabel}
          onConfirm={() => send({ operation: "delete", rowId: deleting }, () => undefined, setTabFailure)}
        />
      ) : null}

      {trailOpen ? (
        <AuditTrailSheet
          table={table.id}
          workspace={workspace}
          entries={auditQuery.data ?? []}
          loading={auditQuery.isPending}
          failed={auditQuery.isError}
          userId={userId}
          onRetry={() => void auditQuery.refetch()}
          onClose={() => setTrailOpen(false)}
        />
      ) : null}
    </div>
  );
}

function LockLine({ reason }: { reason: string }) {
  return (
    <p data-testid="records-lock" className="flex min-w-0 items-start gap-1.5 type-caption text-text-secondary">
      <LockSimpleIcon size={16} aria-hidden="true" className="mt-0.5 shrink-0" />
      <span className="sr-only">Read-only: </span>
      <span>{reason}</span>
    </p>
  );
}
