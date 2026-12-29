import { DownloadSimpleIcon, LockSimpleIcon, MagnifyingGlassIcon, PlugIcon, PlusIcon, PowerIcon, XIcon } from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { BRICKS_COPY, IMPORT_API_COPY, brickCategoryName } from "../../copy/bricks.ts";
import { readinessCopy, subjectOfIssue } from "../../copy/readiness.ts";
import { useCan } from "../../data/permissions.ts";
import type { BricksTab, StudioView } from "../../navigation.ts";
import { canvasLock, canvasLockReason, useStudioStore } from "../../store.ts";
import { retiredBrick } from "@tangebricks/assembler";
import { RetiredBrickNotice } from "../_shared/retired-brick.tsx";
import { TurnOffSheet } from "../_shared/turn-off-sheet.tsx";
import { TurnOnSheet } from "../_shared/turn-on-sheet.tsx";
import { DEFAULT_INTEGRATIONS, computeStudioValidationIssues } from "../../types.ts";
import type { BlueprintState, CatalogBrickManifest } from "../../types.ts";
import { BrickCard } from "../../ui/brick-card.tsx";
import type { BrickCardReviewMark } from "../../ui/brick-card.tsx";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { EmptyState } from "../../ui/empty-state.tsx";
import { PageHeader } from "../../ui/page-header.tsx";
import { InspectorLayout } from "../../ui/inspector.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { brickCategory, brickState, cardMaturity, categoryIcon, groupByCategory, tabCategories, visibleApps, visibleBricks } from "./brick-face.ts";
import type { BrickFilters } from "./brick-face.ts";
import { ImportApiSheet } from "./import-sheet.tsx";
import { useBrickInspector } from "./inspector.tsx";
import { BricksToolbar } from "./toolbar.tsx";
import { authorDisplayName, useProjectPeople } from "../../data/people.ts";

// Story 10.1 (EXPERIENCE.md Bricks, State Patterns; AD-1, AD-2, AD-13; the epic's tracer): the Bricks page on the new
// shell. The tabs In your app, Catalog and Imported APIs, then search, category chips and "Include experimental", all
// in the URL (`tab`, `q`, `category`, `experimental`, mirrored into the store's view). Bricks show as cards grouped by
// category with their state; the curated integrations sit under Apps in Catalog, read-only, pointing to Connections.
// Selecting a card puts the brick in the path, and the brick inspector (story 10.4, ./inspector.tsx) opens beside the
// cards. Turning a brick on or off opens its sheet (10.2, 10.3); Import an API opens the import sheet (10.6,
// ./import-sheet.tsx), and an accepted import lands on Imported APIs.

/** The bricks the page shows as the project's: the project's, or while comparing, the compared state's plus the removed. */
function pageBricks(projectState: BlueprintState | null, diff: { fromState: BlueprintState; toState: BlueprintState } | null): Array<{ id: string }> {
  if (!diff) return projectState?.bricks ?? [];
  const to = diff.toState.bricks ?? [];
  const toIds = new Set(to.map((b) => b.id));
  return [...to, ...(diff.fromState.bricks ?? []).filter((b) => !toIds.has(b.id))];
}

/** The view fields the page reads, as its filters. */
function bricksFilters(view: Pick<StudioView, "bricksTab" | "bricksQuery" | "bricksCategory" | "bricksExperimental">): BrickFilters {
  return { tab: view.bricksTab, query: view.bricksQuery, category: view.bricksCategory, experimental: view.bricksExperimental };
}

/**
 * After a sheet has unmounted, focus goes back to the control that opened it (the card's action, whose label flips
 * between Turn on and Turn off), else the brick's card, else (a brick turned off leaves In your app) the selected tab.
 */
function returnFocus(opener: HTMLElement | null, brickId: string) {
  requestAnimationFrame(() => {
    const target =
      opener?.isConnected === true
        ? opener
        : (document.querySelector<HTMLElement>(`[data-testid$="-brick-card-${CSS.escape(brickId)}"] [data-slot=brick-card-open]`) ??
          document.querySelector<HTMLElement>("[data-testid=view-bricks] [role=tab][aria-selected=true]"));
    target?.focus();
  });
}

const SECTION_PREFIX: Record<Exclude<BricksTab, "imported">, "enabled" | "catalog"> = { app: "enabled", catalog: "catalog" };

export function BricksPage() {
  const projectState = useStudioStore((s) => s.projectState);
  const readiness = useStudioStore((s) => s.readiness);
  const secrets = useStudioStore((s) => s.secrets);
  const catalog = useStudioStore((s) => s.catalog);
  const integrations = useStudioStore((s) => s.integrations ?? DEFAULT_INTEGRATIONS);
  const selection = useStudioStore((s) => s.selection);
  const highlightedTargets = useStudioStore((s) => s.highlightedTargets);
  const userId = useStudioStore((s) => s.user?.id ?? null);
  const people = useProjectPeople(useStudioStore((s) => s.activeProjectId));
  const canvasVisualDiff = useStudioStore((s) => s.canvasVisualDiff);
  const isMutating = useStudioStore((s) => s.isMutating);
  const mutationError = useStudioStore((s) => s.mutationError);
  const activeProjectId = useStudioStore((s) => s.activeProjectId);
  const view = useStudioStore((s) => s.view);
  const setView = useStudioStore((s) => s.setView);
  const selectItem = useStudioStore((s) => s.selectItem);
  const setActiveNav = useStudioStore((s) => s.setActiveNav);
  const setMutationError = useStudioStore((s) => s.setMutationError);

  // AD-13: the role helper decides what the page offers; the turn-on, turn-off and import sheets ask again where they
  // open. A viewer sees why there is no Import, never the button; a replay, comparison or preview disables it, saying so.
  const edit = useCan("edit_blueprint");
  const importGate = useCan("import_api");
  const lock = useStudioStore((s) => canvasLock(s));

  const [enableBrickId, setEnableBrickId] = useState<string | null>(null);
  const [disableBrickId, setDisableBrickId] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  // A dialog opened for one project never stays open on another.
  useEffect(() => {
    setEnableBrickId(null);
    setDisableBrickId(null);
    setImportOpen(false);
  }, [activeProjectId]);

  const filters = bricksFilters(view);
  const project = activeProjectId ?? projectState?.project ?? null;
  const bricks = useMemo(() => pageBricks(projectState, canvasVisualDiff), [projectState, canvasVisualDiff]);
  const enabledIds = useMemo(() => new Set(bricks.map((b) => b.id)), [bricks]);
  const manifests = useMemo(() => Object.values(catalog), [catalog]);
  const apps = useMemo(() => Object.values(integrations).map((entry) => entry.manifest), [integrations]);
  const imported = useMemo(() => Object.entries(projectState?.integrations ?? {}).sort(([a], [b]) => a.localeCompare(b)), [projectState?.integrations]);
  const issues = useMemo(() => computeStudioValidationIssues(projectState, catalog, secrets, readiness), [projectState, catalog, secrets, readiness]);
  const reviewMarks = useMemo(() => {
    const marks = new Map<string, BrickCardReviewMark>();
    if (!canvasVisualDiff) return marks;
    for (const b of canvasVisualDiff.diff.bricks.added) marks.set(b.id, "added");
    for (const b of canvasVisualDiff.diff.bricks.updated) marks.set(b.id, "changed");
    for (const b of canvasVisualDiff.diff.bricks.removed) marks.set(b.id, "removed");
    return marks;
  }, [canvasVisualDiff]);

  // Typing and chips replace the history entry; a tab switch adds one, so Back undoes it.
  const changeView = (patch: Partial<StudioView>) => setView(patch, { replace: true });
  const changeTab = (tab: BricksTab) => setView({ bricksTab: tab, bricksCategory: "", ...(tab === "catalog" ? {} : { bricksExperimental: false }) });
  const clearFilters = () => changeView({ bricksQuery: "", bricksCategory: "", bricksExperimental: false });
  const busyReason = isMutating ? BRICKS_COPY.busy : null;

  // Story 10.6: the control that opened the import sheet; focus goes back to it (else the header's Import) on close.
  const importOpener = useRef<HTMLElement | null>(null);
  const importLockReason = lock ? canvasLockReason(lock) : null;
  const openImport = () => {
    if (!importGate.allowed || importLockReason) return;
    const active = document.activeElement;
    importOpener.current = active instanceof HTMLElement ? active : null;
    setImportOpen(true);
  };
  const closeImport = (imported: string | null) => {
    setImportOpen(false);
    if (imported && view.bricksTab !== "imported") changeTab("imported");
    const opener = importOpener.current;
    importOpener.current = null;
    requestAnimationFrame(() => {
      const target = opener?.isConnected === true ? opener : document.querySelector<HTMLElement>("[data-testid=import-api-open]");
      target?.focus();
    });
  };

  // The control that opened the turn-on sheet; focus goes back to it (or to its card) when the sheet closes.
  const enableOpener = useRef<HTMLElement | null>(null);
  const openEnable = (brickId: string) => {
    if (!edit.allowed) return;
    setMutationError(null);
    const active = document.activeElement;
    enableOpener.current = active instanceof HTMLElement ? active : null;
    setEnableBrickId(brickId);
  };
  const closeEnable = (brickId: string, turnedOn: string | null) => {
    setEnableBrickId(null);
    if (turnedOn) selectItem({ kind: "brick", id: turnedOn });
    const opener = enableOpener.current;
    enableOpener.current = null;
    returnFocus(opener, brickId);
  };
  // Story 10.3: the control that opened the turn-off sheet, the same way.
  const disableOpener = useRef<HTMLElement | null>(null);
  const openDisable = (brickId: string) => {
    if (!edit.allowed) return;
    setMutationError(null);
    const active = document.activeElement;
    disableOpener.current = active instanceof HTMLElement ? active : null;
    setDisableBrickId(brickId);
  };
  const closeDisable = (brickId: string) => {
    setDisableBrickId(null);
    const opener = disableOpener.current;
    disableOpener.current = null;
    returnFocus(opener, brickId);
  };
  // Story 10.4: the selected brick's inspector; "Turn on" beside a brick it needs opens the turn-on sheet. Story 10.5:
  // its footer's Turn off opens the turn-off sheet.
  const brickInspector = useBrickInspector({ onTurnOn: openEnable, onTurnOff: openDisable });

  if (!projectState) {
    return (
      <div data-testid="view-bricks" data-state="loading" className="flex min-w-0 flex-col gap-6">
        <Loading label={BRICKS_COPY.loading}>
          <Skeleton shape="title" className="w-1/4" />
          <Skeleton shape="control" className="w-full" />
          <Skeleton shape="row" className="w-1/2" />
          <Skeleton shape="row" className="w-1/3" />
        </Loading>
      </div>
    );
  }

  const appBricks = visibleBricks(manifests, enabledIds, { ...filters, tab: "app", query: "", category: "" });
  const catalogBricks = visibleBricks(manifests, enabledIds, { ...filters, tab: "catalog", query: "", category: "" });
  const catalogApps = visibleApps(apps, { ...filters, tab: "catalog", query: "", category: "" });
  const absent = [...enabledIds].filter((id) => !catalog[id]);
  // Story 14.5: a retired brick never comes back to the catalog, so it gets its own notice with Turn off.
  const retired = absent.filter((id) => retiredBrick(id));
  const missing = absent.filter((id) => !retiredBrick(id));

  const shownBricks = visibleBricks(manifests, enabledIds, filters);
  const shownApps = visibleApps(apps, filters);
  const groups = groupByCategory(shownBricks);
  const filtered = filters.query.trim() !== "" || filters.category !== "";

  const brickCard = (manifest: CatalogBrickManifest, prefix: "enabled" | "catalog") => {
    const state = brickState(manifest.id, enabledIds, issues);
    const highlight = highlightedTargets[`brick:${manifest.id}`] ?? highlightedTargets[manifest.id];
    const review = reviewMarks.get(manifest.id) ?? null;
    const on = state !== "off";
    // Story 10.1 review: a card that needs setup says why, in the readiness copy's plain sentence (AD-10).
    const firstIssue = state === "needs-setup" ? issues.find((issue) => issue.brickId === manifest.id) : undefined;
    const note = firstIssue ? readinessCopy(firstIssue.code, subjectOfIssue(firstIssue), { withDetails: false }).sentence : undefined;
    return (
      <BrickCard
        key={manifest.id}
        name={manifest.ui?.displayName ?? manifest.id}
        summary={manifest.ui?.summary}
        icon={categoryIcon(brickCategory(manifest))}
        state={state}
        version={manifest.version}
        maturity={cardMaturity(manifest)}
        review={review}
        note={note}
        highlighted={Boolean(highlight)}
        author={highlight ? { label: authorDisplayName(highlight.author, userId, people), agent: highlight.isAgent } : undefined}
        selected={selection?.kind === "brick" && selection.id === manifest.id}
        onOpen={() => selectItem({ kind: "brick", id: manifest.id })}
        action={
          edit.allowed && review !== "removed"
            ? {
                label: on ? BRICKS_COPY.turnOff : BRICKS_COPY.turnOn,
                icon: on ? PowerIcon : PlusIcon,
                onClick: () => (on ? openDisable(manifest.id) : openEnable(manifest.id)),
                disabledReason: busyReason,
                testId: `${prefix}-brick-${on ? "disable" : "enable"}-${manifest.id}`,
              }
            : undefined
        }
        testId={`${prefix}-brick-card-${manifest.id}`}
        metaTestId={`${prefix}-brick-maturity-${manifest.id}`}
        reviewTestId={`diff-badge-brick-${review ?? ""}-${manifest.id}`}
        authorTestId={`brick-author-badge-${manifest.id}`}
      />
    );
  };

  const grid = (children: ReactNode) => <div className="grid min-w-0 grid-cols-3 gap-3">{children}</div>;

  const noMatch = (
    <div data-testid="bricks-no-match" className="rounded-md elev-1">
      <EmptyState
        title={BRICKS_COPY.noMatchTitle}
        body={BRICKS_COPY.noMatchBody}
        action={{ label: BRICKS_COPY.noMatchAction, icon: XIcon, onClick: clearFilters }}
      />
    </div>
  );

  let content: ReactNode;
  if (filters.tab === "imported") {
    const q = filters.query.trim().toLowerCase();
    const shownImported = imported.filter(([app, record]) => !q || app.toLowerCase().includes(q) || record.manifest.ui.displayName.toLowerCase().includes(q));
    content =
      imported.length === 0 ? (
        <div data-testid="bricks-imported-empty" className="rounded-md elev-1">
          <EmptyState
            title={BRICKS_COPY.importedEmptyTitle}
            body={BRICKS_COPY.importedEmptyBody}
            action={
              importGate.allowed
                ? {
                    label: BRICKS_COPY.importApi,
                    icon: DownloadSimpleIcon,
                    onClick: openImport,
                    ...(importLockReason ? { disabledReason: importLockReason } : {}),
                  }
                : // A viewer gets no Import (the header says why); the catalog is what they can look at instead.
                  { label: BRICKS_COPY.appEmptyAction, icon: MagnifyingGlassIcon, onClick: () => changeTab("catalog") }
            }
          />
        </div>
      ) : shownImported.length === 0 ? (
        noMatch
      ) : (
        grid(
          shownImported.map(([app, record]) => {
            const m = record.manifest;
            let host = m.baseUrl;
            try {
              host = new URL(m.baseUrl).host;
            } catch {
              // keep the raw base URL
            }
            const source = record.source.kind === "url" ? record.source.url : BRICKS_COPY.importedUpload(record.source.filename);
            // Story 10.6: how faithfully it matches its spec, when the record says (older records may not).
            const fidelity = (m.fidelity as { level?: string } | undefined)?.level;
            return (
              <BrickCard
                key={app}
                name={m.ui.displayName}
                icon={PlugIcon}
                tag={BRICKS_COPY.importedTag}
                facts={[
                  { label: BRICKS_COPY.importedHost, value: host },
                  { label: BRICKS_COPY.importedOperations, value: String(m.operations.length) },
                  { label: BRICKS_COPY.importedAuth, value: m.auth.type },
                  { label: BRICKS_COPY.importedSource, value: source },
                  ...(fidelity ? [{ label: IMPORT_API_COPY.importedFidelity, value: IMPORT_API_COPY.fidelity[fidelity] ?? fidelity }] : []),
                ]}
                testId={`imported-integration-card-${app}`}
              />
            );
          }),
        )
      );
  } else if (filters.tab === "app" && appBricks.length === 0 && absent.length === 0) {
    content = (
      <div data-testid="bricks-app-empty" className="rounded-md elev-1">
        <EmptyState
          title={BRICKS_COPY.appEmptyTitle}
          body={BRICKS_COPY.appEmptyBody}
          action={{ label: BRICKS_COPY.appEmptyAction, icon: MagnifyingGlassIcon, onClick: () => changeTab("catalog") }}
        />
      </div>
    );
  } else if (groups.length === 0 && shownApps.length === 0) {
    content = filtered || filters.tab === "catalog" ? noMatch : null;
  } else {
    const prefix = SECTION_PREFIX[filters.tab];
    content = (
      <div className="flex min-w-0 flex-col gap-6">
        {groups.map((group) => (
          <section
            key={group.category}
            aria-labelledby={`bricks-group-${group.category}`}
            data-testid={`bricks-group-${group.category}`}
            className="flex min-w-0 flex-col gap-3"
          >
            <h2 id={`bricks-group-${group.category}`} className="flex items-center gap-2 type-label text-text-secondary">
              {brickCategoryName(group.category)}
              <span className="type-caption text-text-muted tabular-nums">{group.bricks.length}</span>
            </h2>
            {grid(group.bricks.map((m) => brickCard(m, prefix)))}
          </section>
        ))}
        {shownApps.length > 0 ? (
          <section aria-labelledby="bricks-group-apps" data-testid="bricks-group-apps" className="flex min-w-0 flex-col gap-3">
            <h2 id="bricks-group-apps" className="flex items-center gap-2 type-label text-text-secondary">
              {brickCategoryName("apps")}
              <span className="type-caption text-text-muted tabular-nums">{shownApps.length}</span>
            </h2>
            <p className="type-caption text-text-secondary">{BRICKS_COPY.appsNote}</p>
            {grid(
              shownApps.map((m) => (
                <BrickCard
                  key={m.app}
                  name={m.ui?.displayName ?? m.ui?.title ?? m.app}
                  summary={m.ui?.summary}
                  icon={categoryIcon("apps")}
                  version={m.version}
                  maturity={cardMaturity(m)}
                  action={{
                    label: BRICKS_COPY.openConnections,
                    icon: PlugIcon,
                    onClick: () => setActiveNav("connections"),
                    testId: `integration-open-connections-${m.app}`,
                  }}
                  testId={`integration-card-${m.app}`}
                  metaTestId={`integration-maturity-${m.app}`}
                />
              )),
            )}
          </section>
        ) : null}
      </div>
    );
  }

  const tabItems: Array<{ value: BricksTab; label: string; count: number }> = [
    { value: "app", label: BRICKS_COPY.tabs.app, count: appBricks.length },
    { value: "catalog", label: BRICKS_COPY.tabs.catalog, count: catalogBricks.length + catalogApps.length },
    { value: "imported", label: BRICKS_COPY.tabs.imported, count: imported.length },
  ];
  const categories = filters.tab === "imported" ? [] : tabCategories(manifests, enabledIds, filters, apps.length > 0);

  return (
    <div data-testid="view-bricks" data-state="ready" data-tab={filters.tab} className="flex h-full min-h-0 min-w-0 flex-col">
      <InspectorLayout storageKey="bricks" className="h-full min-h-0" inspector={brickInspector.inspector}>
        <div data-testid="bricks-content" className="flex min-h-0 min-w-0 flex-1 flex-col gap-6 overflow-y-auto pr-2">
          <PageHeader
            title={BRICKS_COPY.title}
            description={BRICKS_COPY.description}
            actions={
              importGate.allowed ? (
                <Button
                  icon={DownloadSimpleIcon}
                  data-testid="import-api-open"
                  onClick={openImport}
                  disabled={Boolean(importLockReason)}
                  disabledReason={importLockReason ?? ""}
                >
                  {BRICKS_COPY.importApi}
                </Button>
              ) : (
                <span data-testid="import-api-reason" className="inline-flex min-w-0 items-center gap-1.5 type-caption text-text-secondary">
                  <LockSimpleIcon size={14} aria-hidden="true" className="shrink-0" />
                  <span>{importGate.reason}</span>
                </span>
              )
            }
            tabs={{
              label: BRICKS_COPY.tabsLabel,
              value: filters.tab,
              onValueChange: (value) => changeTab(value as BricksTab),
              items: tabItems,
              panel: (
                <div className="flex min-w-0 flex-col gap-6">
                  <BricksToolbar
                    query={filters.query}
                    onQueryChange={(bricksQuery) => changeView({ bricksQuery })}
                    categories={categories}
                    category={filters.category}
                    onCategoryChange={(bricksCategory) => changeView({ bricksCategory })}
                    experimental={
                      filters.tab === "catalog"
                        ? { pressed: filters.experimental, onChange: (bricksExperimental) => changeView({ bricksExperimental }) }
                        : undefined
                    }
                    readOnlyReason={edit.allowed ? null : edit.reason}
                  />
                  {mutationError && !enableBrickId && !disableBrickId ? (
                    <div data-testid="mutation-error-alert">
                      <Callout
                        variant="danger"
                        title={BRICKS_COPY.mutationFailed}
                        details={mutationError}
                        action={{ label: BRICKS_COPY.dismiss, onClick: () => setMutationError(null) }}
                      />
                    </div>
                  ) : null}
                  {filters.tab === "app"
                    ? retired.map((id) => (
                        <RetiredBrickNotice key={id} brickId={id} {...(edit.allowed && !lock && !isMutating ? { onTurnOff: openDisable } : {})} />
                      ))
                    : null}
                  {missing.length > 0 && filters.tab === "app" ? (
                    <div data-testid="bricks-partial">
                      <Callout variant="warn" title={BRICKS_COPY.partialTitle(missing.length)}>
                        {BRICKS_COPY.partialBody}
                      </Callout>
                    </div>
                  ) : null}
                  {content}
                </div>
              ),
            }}
          />
        </div>
      </InspectorLayout>
      {brickInspector.guard}
      <TurnOnSheet
        brickId={enableBrickId}
        onClose={(turnedOn) => {
          if (enableBrickId) closeEnable(enableBrickId, turnedOn);
        }}
      />
      <TurnOffSheet
        brickId={disableBrickId}
        onClose={() => {
          if (disableBrickId) closeDisable(disableBrickId);
        }}
      />
      <ImportApiSheet project={importOpen ? project : null} onClose={closeImport} />
    </div>
  );
}
