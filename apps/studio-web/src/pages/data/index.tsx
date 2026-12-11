import { CoinsIcon, LockSimpleIcon, PlusIcon, PowerIcon, TableIcon } from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { DATA_COPY } from "../../copy/data.ts";
import { readinessCopy, subjectOfIssue } from "../../copy/readiness.ts";
import { useCan } from "../../data/permissions.ts";
import { WALLET_LEDGER_ID } from "../../navigation.ts";
import type { DataSubTab } from "../../navigation.ts";
import { useStudioStore } from "../../store.ts";
import { computeStudioValidationIssues } from "../../types.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { EmptyState } from "../../ui/empty-state.tsx";
import { PageHeader } from "../../ui/page-header.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { TableList } from "../../ui/table-list.tsx";
import type { TableListItem, TableListSelectHow } from "../../ui/table-list.tsx";
import type { Status } from "../../ui/tag.tsx";
import { ApiTab } from "./api-tab.tsx";
import { FieldsTab } from "./fields-tab.tsx";
import { NewTableSheet } from "./new-table-sheet.tsx";
import { RecordsTab } from "./records-tab.tsx";
import { DATA_TABLES_BRICK, WALLET_BRICK, dataTables, findTable, pageEntities } from "./tables.ts";
import type { DataTableEntry } from "./tables.ts";
import { WalletLedger } from "./wallet-ledger.tsx";
import { authorDisplayName, useProjectPeople } from "../../data/people.ts";

// Story 10.7 (EXPERIENCE.md Data, List + detail, State Patterns; AD-1, AD-2, AD-13; R7, R13): the Data page on the new
// shell. A left list of the project's tables, then "System ledgers" with a lock; Up and Down move the selection (the
// table in the path) and the detail follows: the table's name, where it came from, and the tabs Records, Fields and API
// (`?tab=`). Each tab is its own file: Records (10.8), Fields (10.9) and API (10.10). The wallet ledger is story
// 10.11's page; a system ledger's tables open read-only everywhere.

const REVIEW_STATUS: Record<"added" | "changed" | "removed", Status> = { added: "ok", changed: "warn", removed: "danger" };

/** The description under a table's name: where it came from. */
function sourceText(table: DataTableEntry): string {
  const source = table.source;
  switch (source.kind) {
    case "blueprint":
      return DATA_COPY.source.blueprint;
    case "brick":
      return DATA_COPY.source.brick(source.brickName);
    case "ledger":
      return DATA_COPY.source.ledger(source.brickName);
    case "wallet-ledger":
      return DATA_COPY.source.walletLedger;
    case "unknown":
      return DATA_COPY.source.unknown;
  }
}

export function DataPage() {
  const projectState = useStudioStore((s) => s.projectState);
  const readiness = useStudioStore((s) => s.readiness);
  const secrets = useStudioStore((s) => s.secrets);
  const catalog = useStudioStore((s) => s.catalog);
  const selection = useStudioStore((s) => s.selection);
  const highlightedTargets = useStudioStore((s) => s.highlightedTargets);
  const userId = useStudioStore((s) => s.user?.id ?? null);
  const people = useProjectPeople(useStudioStore((s) => s.activeProjectId));
  const canvasVisualDiff = useStudioStore((s) => s.canvasVisualDiff);
  const activeProjectId = useStudioStore((s) => s.activeProjectId);
  const activeNav = useStudioStore((s) => s.activeNav);
  const tab = useStudioStore((s) => s.view.dataTab);
  const setView = useStudioStore((s) => s.setView);
  const selectItem = useStudioStore((s) => s.selectItem);

  // AD-13: the role helper decides what the page offers; the New table sheet and the Fields tab ask again.
  const edit = useCan("edit_blueprint");

  // The New table sheet is open; it belongs to the project it was started on.
  const [creating, setCreating] = useState(false);
  // The table just created, whose Fields say it was saved.
  const [createdTable, setCreatedTable] = useState<string | null>(null);
  useEffect(() => {
    setCreating(false);
    setCreatedTable(null);
  }, [activeProjectId]);

  const entities = useMemo(() => pageEntities(projectState, canvasVisualDiff), [projectState, canvasVisualDiff]);
  const brickIds = useMemo(() => (canvasVisualDiff?.toState.bricks ?? projectState?.bricks ?? []).map((b) => b.id), [canvasVisualDiff, projectState?.bricks]);
  const list = useMemo(() => dataTables(entities, brickIds, catalog), [entities, brickIds, catalog]);
  const issues = useMemo(() => computeStudioValidationIssues(projectState, catalog, secrets, readiness), [projectState, catalog, secrets, readiness]);
  const reviewMarks = useMemo(() => {
    const marks = new Map<string, "added" | "changed" | "removed">();
    if (!canvasVisualDiff) return marks;
    for (const e of canvasVisualDiff.diff.entities.added) marks.set(e.name, "added");
    for (const e of canvasVisualDiff.diff.entities.updated) marks.set(e.name, "changed");
    for (const e of canvasVisualDiff.diff.entities.removed) marks.set(e.name, "removed");
    return marks;
  }, [canvasVisualDiff]);

  const selectedId = selection?.kind === "entity" ? selection.id : null;
  const firstId = list.tables[0]?.id ?? list.ledgers[0]?.id ?? null;
  const loaded = projectState !== null;

  // The page opens on its first table: an automatic selection, so it replaces the URL rather than adding a step. Not
  // once the store has moved to another page (a run link to Workflows) while this one is still mounted.
  const onPage = activeNav === "data";
  useEffect(() => {
    if (onPage && loaded && !selectedId && firstId) selectItem({ kind: "entity", id: firstId }, undefined, { replace: true });
  }, [onPage, loaded, selectedId, firstId, selectItem]);

  const select = (id: string, how: TableListSelectHow) => {
    setCreating(false);
    setCreatedTable(null);
    // Moving through the list replaces the history entry; a click or Enter adds one.
    selectItem({ kind: "entity", id }, undefined, how === "move" ? { replace: true } : undefined);
  };
  // A tab change adds a history entry, so Back undoes it.
  const changeTab = (next: DataSubTab) => setView({ dataTab: next });
  const openBrick = (brickId: string) => {
    const on = brickIds.includes(brickId);
    const manifest = catalog[brickId];
    const experimental = !on && (manifest?.ui?.derivedTier ?? manifest?.ui?.maturity ?? "experimental") === "experimental";
    // The brick's card on Bricks: In your app when it is on, else the Catalog (with experimental bricks when it is one).
    setView({ bricksTab: on ? "app" : "catalog", bricksQuery: "", bricksCategory: "", bricksExperimental: experimental }, { replace: true });
    selectItem({ kind: "brick", id: brickId }, "bricks");
  };
  // A new table, once saved, opens on its Fields: one new history entry, so Back returns to where the user was (the
  // tab is set without a navigation of its own, which would rewrite the entry the user came from).
  const created = (name: string) => {
    setCreating(false);
    setCreatedTable(name);
    useStudioStore.setState((state) => ({ view: { ...state.view, dataTab: "fields" } }));
    selectItem({ kind: "entity", id: name });
  };
  const startCreating = () => {
    if (!edit.allowed) return;
    setCreating(true);
  };
  // A removed table leaves for the next one in the list (or the page's empty state), replacing the entry it named;
  // focus moves to that table in the list, as the button that removed it is gone.
  const listColumn = useRef<HTMLElement>(null);
  const removed = (name: string) => {
    setCreatedTable(null);
    const next = list.tables.find((t) => t.id !== name) ?? list.ledgers[0];
    selectItem(next ? { kind: "entity", id: next.id } : null, undefined, { replace: true });
    requestAnimationFrame(() => listColumn.current?.querySelector<HTMLElement>('[role="option"][aria-selected="true"], button')?.focus());
  };

  if (!loaded) {
    return (
      <div data-testid="view-data" data-state="loading" className="flex min-w-0 items-start gap-6">
        <Loading label={DATA_COPY.loading} className="flex w-sidebar-width shrink-0 flex-col gap-2">
          <Skeleton shape="title" className="w-1/2" />
          <Skeleton shape="row" className="w-full" />
          <Skeleton shape="row" className="w-full" />
          <Skeleton shape="row" className="w-2/3" />
        </Loading>
        <div className="flex min-w-0 flex-1 flex-col gap-4">
          <Skeleton shape="title" className="w-1/4" />
          <Skeleton shape="control" className="w-1/2" />
          <Skeleton shape="row" className="w-full" />
        </div>
      </div>
    );
  }

  const item = (entry: DataTableEntry): TableListItem => {
    const name = entry.id;
    const highlight = highlightedTargets[`entity:${name}`] ?? highlightedTargets[name];
    const review = reviewMarks.get(name);
    const tags: NonNullable<TableListItem["tags"]> = [];
    if (review) tags.push({ status: REVIEW_STATUS[review], word: DATA_COPY.review[review], testId: `diff-badge-entity-${review}-${name}` });
    // Story 10.1's rule: a row that needs attention says why, in the readiness copy's plain sentence (AD-10).
    const firstIssue = entry.source.kind === "blueprint" ? issues.find((issue) => issue.entityName === name) : undefined;
    if (firstIssue) tags.push({ status: "warn", word: DATA_COPY.needsAttention, testId: `inline-issue-badge-${name}` });
    const ledger = entry.source.kind === "ledger" || entry.source.kind === "wallet-ledger";
    return {
      id: name,
      name: entry.source.kind === "wallet-ledger" ? DATA_COPY.walletLedgerName : name,
      plain: entry.source.kind === "wallet-ledger",
      icon: entry.source.kind === "wallet-ledger" ? CoinsIcon : TableIcon,
      locked: ledger,
      tags,
      note: firstIssue ? readinessCopy(firstIssue.code, subjectOfIssue(firstIssue), { withDetails: false }).sentence : undefined,
      author: highlight ? { label: authorDisplayName(highlight.author, userId, people), agent: highlight.isAgent } : undefined,
      testId: ledger ? `data-ledger-item-${name}` : `entity-list-item-${name}`,
      authorTestId: `entity-author-badge-${name}`,
    };
  };

  const empty = list.tables.length === 0 && list.ledgers.length === 0;
  const selected = selectedId ? findTable(list, selectedId) : null;
  const editReason = edit.allowed ? null : edit.reason;

  let detail: ReactNode;
  // Whether the detail shows a page header, whose title is then the page's one h1.
  let detailTitled = true;
  if (empty && !selected) {
    detailTitled = false;
    detail = list.dataTablesBrickOn ? (
      <div data-testid="data-empty-no-tables" className="rounded-md elev-1">
        <EmptyState
          title={DATA_COPY.noTablesTitle}
          body={DATA_COPY.noTablesBody}
          action={{ label: DATA_COPY.newTable, icon: PlusIcon, onClick: startCreating, ...(editReason ? { disabledReason: editReason } : {}) }}
        />
      </div>
    ) : (
      <div data-testid="data-empty-brick-off" className="rounded-md elev-1">
        <EmptyState
          title={DATA_COPY.brickOffTitle}
          body={DATA_COPY.brickOffBody}
          action={{
            label: DATA_COPY.turnOn,
            icon: PowerIcon,
            onClick: () => openBrick(DATA_TABLES_BRICK),
            ...(editReason ? { disabledReason: editReason } : {}),
          }}
        />
      </div>
    );
  } else if (selected?.id === WALLET_LEDGER_ID && selected.source.kind !== "wallet-ledger") {
    // The wallet ledger from a link, with no wallet or usage brick on.
    detail = (
      <>
        <PageHeader title={DATA_COPY.walletLedgerName} />
        <div data-testid="data-empty-wallet-off" className="rounded-md elev-1">
          <EmptyState
            title={DATA_COPY.walletOffTitle}
            body={DATA_COPY.walletOffBody}
            action={{ label: DATA_COPY.openBrick, icon: CoinsIcon, onClick: () => openBrick(WALLET_BRICK) }}
          />
        </div>
      </>
    );
  } else if (selected?.source.kind === "wallet-ledger") {
    detail = (
      <>
        <PageHeader title={DATA_COPY.walletLedgerName} description={sourceText(selected)} />
        {/* A fresh page per project, so a workspace or an answer never carries over. */}
        <WalletLedger key={activeProjectId ?? ""} onOpenBrick={openBrick} />
      </>
    );
  } else if (selected) {
    const entity = selected.source.kind === "blueprint" ? entities.find((e) => e.name === selected.id) : undefined;
    let panel: ReactNode;
    if (tab === "fields") {
      panel = (
        <FieldsTab
          key={selected.id}
          table={selected}
          entity={entity}
          saved={createdTable === selected.id}
          onOpenBrick={openBrick}
          onOpenRecords={() => changeTab("records")}
          onTableRemoved={removed}
        />
      );
    } else if (tab === "api") {
      panel = (
        <ApiTab key={selected.id} table={selected} entity={entity} brickIds={brickIds} onOpenBrick={openBrick} onOpenRecords={() => changeTab("records")} />
      );
    } else {
      // A fresh tab per project and table, so a filter, a window or an open sheet never carries over.
      panel = <RecordsTab key={`${activeProjectId ?? ""}:${selected.id}`} table={selected} entity={entity} onOpenBrick={openBrick} />;
    }
    detail = (
      <PageHeader
        title={selected.id}
        description={sourceText(selected)}
        tabs={{
          label: DATA_COPY.tabsLabel,
          value: tab,
          onValueChange: (value) => changeTab(value as DataSubTab),
          items: [
            { value: "records", label: DATA_COPY.tabs.records },
            { value: "fields", label: DATA_COPY.tabs.fields, ...(entity ? { count: entity.fields.length } : {}) },
            { value: "api", label: DATA_COPY.tabs.api },
          ],
          panel: (
            <div data-testid="data-tab-panel" data-tab={tab} className="flex min-w-0 flex-col gap-6">
              {panel}
            </div>
          ),
        }}
      />
    );
  } else {
    // The first table is being selected.
    detailTitled = false;
    detail = null;
  }

  return (
    <div data-testid="view-data" data-state={empty ? "empty" : "ready"} className="flex min-w-0 items-start gap-6">
      <aside ref={listColumn} aria-label={DATA_COPY.listLabel} data-testid="data-list-column" className="flex w-sidebar-width shrink-0 flex-col gap-3">
        <div className="flex min-w-0 items-center justify-between gap-2">
          {/* One h1 per page: the table's name when one is open, else the page's name. */}
          {detailTitled ? <h2 className="type-h1 text-text-primary">{DATA_COPY.title}</h2> : <h1 className="type-h1 text-text-primary">{DATA_COPY.title}</h1>}
          {edit.allowed ? <Button iconOnly icon={PlusIcon} aria-label={DATA_COPY.newTable} data-testid="data-new-table" onClick={startCreating} /> : null}
        </div>
        {editReason ? (
          <p data-testid="data-read-only" className="flex min-w-0 items-start gap-1.5 type-caption text-text-secondary">
            <LockSimpleIcon size={14} aria-hidden="true" className="mt-0.5 shrink-0" />
            <span>{editReason}</span>
          </p>
        ) : null}
        {empty ? null : (
          <TableList
            label={DATA_COPY.listLabel}
            data-testid="data-table-list"
            lockedLabel={DATA_COPY.ledgerLocked}
            selectedId={selectedId}
            onSelect={select}
            groups={[
              { id: "tables", items: list.tables.map(item) },
              { id: "ledgers", label: DATA_COPY.ledgersGroup, items: list.ledgers.map(item) },
            ]}
          />
        )}
      </aside>
      <section aria-label={selected ? selected.id : DATA_COPY.title} data-testid="data-detail" className="flex min-w-0 flex-1 flex-col gap-6">
        {list.missingBricks.length > 0 ? (
          <div data-testid="data-partial">
            <Callout variant="warn" title={DATA_COPY.partialTitle(list.missingBricks.length)}>
              {DATA_COPY.partialBody}
            </Callout>
          </div>
        ) : null}
        {detail}
      </section>
      {creating && edit.allowed ? <NewTableSheet onClose={() => setCreating(false)} onCreated={created} /> : null}
    </div>
  );
}
