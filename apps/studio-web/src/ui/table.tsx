import {
  CaretDownIcon,
  CaretLeftIcon,
  CaretRightIcon,
  CaretUpDownIcon,
  CaretUpIcon,
  DotsThreeIcon,
  LockSimpleIcon,
  MagnifyingGlassIcon,
} from "@phosphor-icons/react";
import type { Icon } from "@phosphor-icons/react";
import {
  columnFilteringFeature,
  createColumnHelper,
  createFilteredRowModel,
  createPaginatedRowModel,
  createSortedRowModel,
  rowPaginationFeature,
  rowSortingFeature,
  sortFn_alphanumeric,
  sortFn_basic,
  tableFeatures,
  useTable,
} from "@tanstack/react-table";
import type { Row, RowData } from "@tanstack/react-table";
import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent, ReactNode } from "react";
import { Button } from "./button.tsx";
import { EmptyState } from "./empty-state.tsx";
import type { EmptyStateProps } from "./empty-state.tsx";
import { ErrorState } from "./error-state.tsx";
import type { ErrorStateProps } from "./error-state.tsx";
import { Input } from "./input.tsx";
import { FOCUS_RING, HOVER_MOTION, cn } from "./lib/utils.ts";
import { Menu } from "./menu.tsx";
import { SLOW_LOADING_MESSAGE, Skeleton, useSlowLoading } from "./skeleton.tsx";
import { REVEALS_TRUNCATED, TruncatedText } from "./truncated-text.tsx";

// Table (component-specs 10; DESIGN.md Components: Table), on TanStack Table v9 (headless). An e1 panel: a toolbar,
// then a sticky header on surface-1 with sortable columns and, where a column allows it, a text filter; 36px rows with
// hairline dividers; numbers right-aligned and tabular; ids, revisions and JSON in mono; a ⋯ menu at the end of each
// row, and a row click as the primary action. 25 rows per page. States: loading (skeleton rows at the real row height,
// and a plain message after 10s), empty (the teaching empty state), error (a sentence and Retry), and read-only (a lock
// and the reason in the toolbar; editing actions stay visible, disabled with that reason).
//
// Keyboard: with a row click, the rows are one tab stop; Up and Down move between rows, Home and End jump to the first
// and last on the page, and Enter opens the row. The sort buttons, filters, ⋯ menus and page buttons are ordinary tab
// stops. The component takes props only: the page fetches the rows.

export const PAGE_SIZE = 25;

type ColumnKind = "text" | "number" | "mono";

export interface TableColumn<T> {
  id: string;
  /** Sentence case ("Amount"). */
  header: string;
  /** The cell's value, which sorting and filtering use. */
  value: (row: T) => string | number | null | undefined;
  /** Renders the cell (a Tag, a link); the value is shown as text without it. */
  cell?: (row: T) => ReactNode;
  /** number: right-aligned, tabular. mono: Geist Mono, for ids, revisions and JSON. text by default. */
  kind?: ColumnKind;
  /** The column's data type ("number", "date"), shown in mono after the header name (DESIGN.md Components: Table). */
  type?: string;
  /** Sortable from its header; true by default. */
  sortable?: boolean;
  /** Shows a text filter under the header; false by default (only where the API allows it). */
  filterable?: boolean;
}

/** An action on the toolbar or in a row's ⋯ menu. `edits` marks it as changing data, so read-only disables it. */
export interface TableAction {
  label: string;
  icon?: Icon;
  onSelect: () => void;
  /** The final step of a destructive action (row menus only). */
  danger?: boolean;
  edits?: boolean;
  /** Disables the action and says why. */
  disabledReason?: string;
}

export interface TableProps<T extends RowData> {
  /** What the table holds ("Invoices"); shown in the toolbar and naming the table. */
  label: string;
  columns: TableColumn<T>[];
  rows: T[];
  rowId: (row: T) => string;
  /** A short name for a row ("invoice inv_0042"), used to name its ⋯ menu. */
  rowLabel: (row: T) => string;
  /** The primary action: a row click, or Enter on a focused row. */
  onRowClick?: (row: T) => void;
  rowActions?: (row: T) => TableAction[];
  toolbarActions?: TableAction[];
  loading?: boolean;
  /** Loading for longer than this shows a plain message; 10s by default. */
  slowAfterMs?: number;
  /** Replaces the rows with a sentence and Retry. */
  error?: ErrorStateProps;
  /** The teaching empty state, shown when there are no rows. */
  empty: EmptyStateProps;
  /** Read-only: a lock and this reason in the toolbar, and editing actions disabled with it. */
  readOnlyReason?: string;
  /** The rows are the first page of more (the server holds more): the count reads "50+ rows". */
  more?: boolean;
  /** Layout classes only. */
  className?: string;
}

const features = tableFeatures({
  columnFilteringFeature,
  rowSortingFeature,
  rowPaginationFeature,
  filteredRowModel: createFilteredRowModel(),
  sortedRowModel: createSortedRowModel(),
  paginatedRowModel: createPaginatedRowModel(),
  sortFns: { alphanumeric: sortFn_alphanumeric, basic: sortFn_basic },
});

const SKELETON_ROWS = 5;

// Controls inside a cell (a link, a button) do their own thing; a click on one never opens the row.
const INTERACTIVE =
  'a[href], button, input, select, textarea, label, summary, [role="button"], [role="link"], [role="menuitem"], [role="checkbox"], [role="switch"], [contenteditable="true"]';

function fromInteractive(event: MouseEvent<HTMLTableRowElement>): boolean {
  const target = event.target instanceof Element ? event.target.closest(INTERACTIVE) : null;
  return target !== null && event.currentTarget.contains(target);
}

const ALIGN: Record<ColumnKind, string> = {
  text: "text-left",
  number: "text-right",
  mono: "text-left",
};

const CELL_TYPE: Record<ColumnKind, string> = {
  text: "type-body text-text-primary",
  number: "type-body text-text-primary tabular-nums",
  mono: "type-mono text-text-primary",
};

function readOnlyAction(action: TableAction, readOnlyReason: string | undefined): TableAction {
  return readOnlyReason && action.edits ? { ...action, disabledReason: action.disabledReason ?? readOnlyReason } : action;
}

function ToolbarButton({ action }: { action: TableAction }) {
  return (
    <Button size="dense" icon={action.icon} onClick={action.onSelect} disabled={Boolean(action.disabledReason)} disabledReason={action.disabledReason ?? ""}>
      {action.label}
    </Button>
  );
}

function stringValue(value: string | number | null | undefined): string {
  return value === null || value === undefined ? "" : String(value);
}

export function Table<T extends RowData>(props: TableProps<T>) {
  const {
    label,
    columns,
    rows,
    rowId,
    rowLabel,
    onRowClick,
    rowActions,
    toolbarActions,
    loading = false,
    slowAfterMs,
    error,
    empty,
    readOnlyReason,
    more = false,
    className,
  } = props;
  const labelId = useId();
  const openHintId = useId();

  const columnDefs = useMemo(() => {
    const helper = createColumnHelper<typeof features, T>();
    return columns.map((column) =>
      helper.accessor((row: T): unknown => column.value(row) ?? undefined, {
        id: column.id,
        header: column.header,
        enableSorting: column.sortable ?? true,
        enableColumnFilter: column.filterable ?? false,
        sortDescFirst: false,
        sortUndefined: "last",
        sortFn: column.kind === "number" ? "basic" : "alphanumeric",
        filterFn: (row: Row<typeof features, T>, columnId: string, filterValue: unknown) =>
          stringValue(row.getValue<string | number | undefined>(columnId))
            .toLowerCase()
            .includes(String(filterValue ?? "").toLowerCase()),
      }),
    );
  }, [columns]);

  const table = useTable(
    {
      features,
      columns: columnDefs,
      data: rows,
      getRowId: (row: T) => rowId(row),
      initialState: { pagination: { pageIndex: 0, pageSize: PAGE_SIZE } },
      // A new rows array (a refetch, or rows not memoised by the page) keeps the page; the effect below clamps it.
      autoResetPageIndex: false,
    },
    (state) => ({ pagination: state.pagination, columnFilters: state.columnFilters, sorting: state.sorting }),
  );

  const pageRows = table.getRowModel().rows;
  const filteredCount = table.getFilteredRowModel().rows.length;
  const { pageIndex } = table.state.pagination;
  const filtering = table.state.columnFilters.length > 0;
  const slow = useSlowLoading(loading, slowAfterMs);
  const hasFilters = columns.some((column) => column.filterable);
  const hasActions = Boolean(rowActions);
  const columnCount = columns.length + (hasActions ? 1 : 0);
  const pageCount = table.getPageCount();

  // When the rows shrink (a refetch, a filter) past the current page, move to the last page that exists.
  // Before paint, so the table never shows an empty page.
  useLayoutEffect(() => {
    if (pageCount > 0 && pageIndex >= pageCount) table.setPageIndex(pageCount - 1);
  }, [table, pageCount, pageIndex]);

  // The row that holds the rows' one tab stop: the last one focused on this page, else the first.
  const [activeRowId, setActiveRowId] = useState<string | null>(null);
  const rowElements = useRef(new Map<string, HTMLTableRowElement>());
  const activeId = pageRows.some((row) => row.id === activeRowId) ? activeRowId : (pageRows[0]?.id ?? null);

  const focusRow = (index: number) => {
    const row = pageRows[Math.max(0, Math.min(pageRows.length - 1, index))];
    if (!row) return;
    setActiveRowId(row.id);
    rowElements.current.get(row.id)?.focus();
  };

  const onRowKeyDown = (event: KeyboardEvent<HTMLTableRowElement>, index: number, row: T) => {
    // Keys pressed inside the row (on its ⋯ button) belong to that control.
    if (event.target !== event.currentTarget) return;
    if (event.key === "ArrowDown") focusRow(index + 1);
    else if (event.key === "ArrowUp") focusRow(index - 1);
    else if (event.key === "Home") focusRow(0);
    else if (event.key === "End") focusRow(pageRows.length - 1);
    else if (event.key === "Enter") onRowClick?.(row);
    else return;
    event.preventDefault();
  };

  let body: ReactNode;
  if (error) {
    body = (
      <tr>
        <td colSpan={columnCount} className="px-4 py-6">
          <ErrorState {...error} />
        </td>
      </tr>
    );
  } else if (loading) {
    body = (
      <>
        {Array.from({ length: SKELETON_ROWS }, (_, index) => (
          <tr key={index} data-slot="table-skeleton-row" className="h-row-height border-t border-border-1">
            {columns.map((column) => (
              <td key={column.id} className="px-3">
                <Skeleton className={cn(column.kind === "number" ? "ml-auto w-12" : "w-3/4")} />
              </td>
            ))}
            {hasActions ? <td className="w-10" /> : null}
          </tr>
        ))}
        {slow ? (
          <tr className="border-t border-border-1">
            <td colSpan={columnCount} data-slot="loading-slow" className="px-3 py-2 type-caption text-text-secondary">
              {SLOW_LOADING_MESSAGE}
            </td>
          </tr>
        ) : null}
      </>
    );
  } else if (rows.length === 0) {
    const action = readOnlyReason ? { ...empty.action, disabledReason: empty.action.disabledReason ?? readOnlyReason } : empty.action;
    body = (
      <tr>
        <td colSpan={columnCount}>
          <EmptyState {...empty} action={action} />
        </td>
      </tr>
    );
  } else if (filteredCount === 0) {
    body = (
      <tr>
        <td colSpan={columnCount} className="px-4 py-6">
          <div className="flex flex-col items-start gap-3">
            <p className="type-body text-text-primary">No rows match these filters.</p>
            <Button size="dense" onClick={() => table.resetColumnFilters()}>
              Clear filters
            </Button>
          </div>
        </td>
      </tr>
    );
  } else {
    body = pageRows.map((row, index) => {
      const original = row.original;
      const actions = rowActions?.(original).map((action) => readOnlyAction(action, readOnlyReason));
      return (
        <tr
          key={row.id}
          ref={(el) => {
            if (el) rowElements.current.set(row.id, el);
            else rowElements.current.delete(row.id);
          }}
          data-slot="table-row"
          tabIndex={onRowClick ? (row.id === activeId ? 0 : -1) : undefined}
          aria-describedby={onRowClick ? openHintId : undefined}
          aria-keyshortcuts={onRowClick ? "Enter" : undefined}
          {...(onRowClick ? { [REVEALS_TRUNCATED]: "" } : {})}
          onClick={
            onRowClick
              ? (event) => {
                  if (!fromInteractive(event)) onRowClick(original);
                }
              : undefined
          }
          onFocus={(event) => {
            if (event.target === event.currentTarget) setActiveRowId(row.id);
          }}
          onKeyDown={onRowClick ? (event) => onRowKeyDown(event, index, original) : undefined}
          className={cn("h-row-height border-t border-border-1", onRowClick && cn("cursor-pointer hover:bg-surface-2", HOVER_MOTION, FOCUS_RING))}
        >
          {columns.map((column) => {
            const kind = column.kind ?? "text";
            return (
              <td key={column.id} className={cn("max-w-0 px-3", ALIGN[kind])}>
                {column.cell ? (
                  <div className={cn("flex min-w-0 items-center", kind === "number" && "justify-end")}>{column.cell(original)}</div>
                ) : (
                  <TruncatedText className={CELL_TYPE[kind]}>{stringValue(column.value(original))}</TruncatedText>
                )}
              </td>
            );
          })}
          {actions && actions.length > 0 ? (
            // The menu's clicks and keys stay in its cell, so they never open the row. A row with no action gets no empty menu.
            <td className="w-10 pr-2 text-right" onClick={(event) => event.stopPropagation()}>
              <Menu
                align="end"
                trigger={<Button iconOnly size="dense" variant="ghost" icon={DotsThreeIcon} aria-label={`More actions for ${rowLabel(original)}`} />}
                items={actions.map((action) => ({
                  label: action.label,
                  icon: action.icon,
                  onSelect: action.onSelect,
                  danger: action.danger,
                  disabledReason: action.disabledReason,
                }))}
              />
            </td>
          ) : hasActions ? (
            <td className="w-10" />
          ) : null}
        </tr>
      );
    });
  }

  const showRows = !error && !loading && filteredCount > 0;
  const first = pageIndex * PAGE_SIZE + 1;
  const last = Math.min(filteredCount, (pageIndex + 1) * PAGE_SIZE);

  return (
    <div data-slot="table" data-read-only={readOnlyReason ? "" : undefined} className={cn("flex min-w-0 flex-col overflow-clip rounded-md elev-1", className)}>
      <div data-slot="table-toolbar" className="flex min-h-control-height min-w-0 flex-wrap items-center gap-3 px-3 py-2">
        <span id={labelId} className="type-label text-text-primary">
          {label}
        </span>
        {!error && !loading && rows.length > 0 ? (
          <span className="type-caption text-text-secondary tabular-nums">
            {filtering
              ? `${filteredCount} of ${rows.length}${more ? "+" : ""} rows`
              : `${rows.length}${more ? "+" : ""} ${rows.length === 1 && !more ? "row" : "rows"}`}
          </span>
        ) : null}
        {readOnlyReason ? (
          <span data-slot="table-read-only" className="flex min-w-0 items-center gap-1.5 type-caption text-text-secondary">
            <LockSimpleIcon size={16} aria-hidden="true" className="shrink-0" />
            <span className="sr-only">Read-only: </span>
            {readOnlyReason}
          </span>
        ) : null}
        {toolbarActions && toolbarActions.length > 0 ? (
          <div className="ml-auto flex items-center gap-2">
            {toolbarActions.map((action) => (
              <ToolbarButton key={action.label} action={readOnlyAction(action, readOnlyReason)} />
            ))}
          </div>
        ) : null}
      </div>
      {onRowClick ? (
        <span id={openHintId} hidden>
          Press Enter to open.
        </span>
      ) : null}
      <table aria-labelledby={labelId} aria-busy={loading || undefined} className="w-full table-fixed border-collapse">
        <thead>
          <tr>
            {columns.map((column) => {
              const kind = column.kind ?? "text";
              const tc = table.getColumn(column.id);
              const sorted = tc?.getIsSorted() ?? false;
              const canSort = (tc?.getCanSort() ?? false) && !error && !loading && rows.length > 0;
              const SortIcon = sorted === "asc" ? CaretUpIcon : sorted === "desc" ? CaretDownIcon : CaretUpDownIcon;
              return (
                <th
                  key={column.id}
                  scope="col"
                  aria-sort={canSort ? (sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : "none") : undefined}
                  className={cn("sticky top-0 z-10 h-row-height bg-surface-1 px-3", ALIGN[kind])}
                >
                  {canSort ? (
                    <button
                      type="button"
                      onClick={() => tc?.toggleSorting(undefined, false)}
                      className={cn(
                        "inline-flex max-w-full items-center gap-1 rounded type-label text-text-secondary hover:text-text-primary",
                        kind === "number" && "flex-row-reverse",
                        HOVER_MOTION,
                        FOCUS_RING,
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-1">
                        <span className="min-w-0 truncate">{column.header}</span>
                        {column.type ? <ColumnType type={column.type} /> : null}
                      </span>
                      <SortIcon size={14} aria-hidden="true" className={cn("shrink-0", sorted ? "text-text-primary" : "text-text-muted")} />
                    </button>
                  ) : (
                    <span className={cn("flex min-w-0 items-center gap-1 type-label text-text-secondary", kind === "number" && "justify-end")}>
                      <span className="min-w-0 truncate">{column.header}</span>
                      {column.type ? <ColumnType type={column.type} /> : null}
                    </span>
                  )}
                </th>
              );
            })}
            {hasActions ? (
              <th scope="col" className="sticky top-0 z-10 w-10 bg-surface-1">
                <span className="sr-only">Actions</span>
              </th>
            ) : null}
          </tr>
          {hasFilters && !error && !loading && rows.length > 0 ? (
            <tr data-slot="table-filters">
              {columns.map((column) => {
                const tc = table.getColumn(column.id);
                return (
                  <td key={column.id} className="sticky top-row-height z-10 bg-surface-1 px-2 pb-2">
                    {column.filterable && tc ? (
                      <Input
                        size="dense"
                        icon={MagnifyingGlassIcon}
                        aria-label={`Filter ${column.header}`}
                        placeholder="Filter"
                        value={String(tc.getFilterValue() ?? "")}
                        onChange={(event) => {
                          tc.setFilterValue(event.target.value === "" ? undefined : event.target.value);
                          table.setPageIndex(0);
                        }}
                      />
                    ) : null}
                  </td>
                );
              })}
              {hasActions ? <td className="sticky top-row-height z-10 bg-surface-1" /> : null}
            </tr>
          ) : null}
        </thead>
        <tbody>{body}</tbody>
      </table>
      {showRows ? (
        <div data-slot="table-pagination" className="flex min-w-0 items-center justify-between gap-3 border-t border-border-1 px-3 py-2">
          <span aria-live="polite" className="type-caption text-text-secondary tabular-nums">
            {first}–{last} of {filteredCount}
          </span>
          {pageCount > 1 ? (
            <div className="flex items-center gap-2">
              <span className="type-caption text-text-secondary tabular-nums">
                Page {pageIndex + 1} of {pageCount}
              </span>
              <PageButton
                icon={CaretLeftIcon}
                label="Previous page"
                onClick={() => table.previousPage()}
                disabledReason={table.getCanPreviousPage() ? undefined : "This is the first page."}
              />
              <PageButton
                icon={CaretRightIcon}
                label="Next page"
                onClick={() => table.nextPage()}
                disabledReason={table.getCanNextPage() ? undefined : "This is the last page."}
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** The column's type in mono after its name; a hidden comma keeps the two words apart in the header's name. */
function ColumnType({ type }: { type: string }) {
  return (
    <span className="shrink-0 type-mono text-text-muted">
      <span className="sr-only">, </span>
      {type}
    </span>
  );
}

function PageButton({ icon, label, onClick, disabledReason }: { icon: Icon; label: string; onClick: () => void; disabledReason?: string }) {
  // One element whether or not it is disabled, so reaching the last page never drops the focus.
  return (
    <Button iconOnly size="dense" icon={icon} aria-label={label} onClick={onClick} disabled={Boolean(disabledReason)} disabledReason={disabledReason ?? ""} />
  );
}
