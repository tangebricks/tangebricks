import { CaretDownIcon, CaretRightIcon, CopyIcon, FlowArrowIcon, ListIcon, PuzzlePieceIcon } from "@phosphor-icons/react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { API_COPY, DATA_COPY } from "../../copy/data.ts";
import { useStudioStore } from "../../store.ts";
import type { EntityDefinition } from "../../types.ts";
import { Button } from "../../ui/button.tsx";
import { CodeBlock } from "../../ui/code-block.tsx";
import { EmptyState } from "../../ui/empty-state.tsx";
import { tableDdl, tableRoutes, tableUsedBy } from "./api.ts";
import type { TableRoute } from "./api.ts";
import { DATA_TABLES_BRICK } from "./tables.ts";
import type { DataTableEntry } from "./tables.ts";

// Story 10.10 (EXPERIENCE.md Data, API; R10): a declared table's routes, each with its request to copy (a curl, from
// the app's own OpenAPI document), what uses the table (the bricks that serve it and the workflows whose steps name
// it), and "Show SQL" with the migration the deploy runs, collapsed. The tab only reads: nothing here changes the
// blueprint, so a viewer, Production and a comparison see the same thing. A brick's table links to its brick.

export interface ApiTabProps {
  table: DataTableEntry;
  /** The blueprint's table (while comparing, the compared state's). */
  entity?: EntityDefinition;
  /** The bricks that are on (while comparing, the compared state's). */
  brickIds: readonly string[];
  onOpenBrick: (brickId: string) => void;
  onOpenRecords: () => void;
}

export function ApiTab({ table, entity, brickIds, onOpenBrick, onOpenRecords }: ApiTabProps) {
  const source = table.source;
  if (source.kind === "blueprint" && entity) return <TableApi entity={entity} brickIds={brickIds} onOpenBrick={onOpenBrick} />;
  if (source.kind === "brick" || source.kind === "ledger") {
    return (
      <div data-testid="data-api-tab" className="rounded-md elev-1">
        <EmptyState
          title={DATA_COPY.brickApi(source.brickName)}
          body={DATA_COPY.brickApiBody}
          action={{ label: DATA_COPY.openBrick, icon: PuzzlePieceIcon, onClick: () => onOpenBrick(source.brickId) }}
        />
      </div>
    );
  }
  return (
    <div data-testid="data-api-tab" className="rounded-md elev-1">
      <EmptyState
        title={DATA_COPY.unknownFields}
        body={DATA_COPY.unknownFieldsBody}
        action={{ label: DATA_COPY.openRecords, icon: ListIcon, onClick: onOpenRecords }}
      />
    </div>
  );
}

type CopyStatus = { route: TableRoute; ok: boolean } | null;

/** How long the copy status stays empty before it is filled, so a repeated message is announced again. */
const REANNOUNCE_MS = 100;

function TableApi({ entity, brickIds, onOpenBrick }: { entity: EntityDefinition; brickIds: readonly string[]; onOpenBrick: (brickId: string) => void }) {
  const catalog = useStudioStore((s) => s.catalog);
  const projectState = useStudioStore((s) => s.projectState);
  const canvasVisualDiff = useStudioStore((s) => s.canvasVisualDiff);
  const selectItem = useStudioStore((s) => s.selectItem);
  const workflows = canvasVisualDiff?.toState.workflows ?? projectState?.workflows;

  const name = entity.name;
  const { routes, served, refused } = useMemo(() => tableRoutes(entity, brickIds, catalog), [entity, brickIds, catalog]);
  const usedBy = useMemo(() => tableUsedBy(name, brickIds, catalog, workflows ?? []), [name, brickIds, catalog, workflows]);
  const ddl = useMemo(() => tableDdl(entity), [entity]);

  // One polite status for the tab says what was copied (or how to copy by hand); focus stays on the button.
  const [status, setStatus] = useState<CopyStatus>(null);
  const reset = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => void (reset.current && clearTimeout(reset.current)), []);
  const copy = async (route: TableRoute) => {
    let ok = true;
    try {
      await navigator.clipboard.writeText(route.request);
    } catch {
      ok = false;
    }
    // A second copy within the 4 s says it again: the status is emptied first, then filled after a beat, so the screen
    // reader hears a change even when the words are the same.
    if (reset.current) clearTimeout(reset.current);
    setStatus(null);
    reset.current = setTimeout(() => {
      setStatus({ route, ok });
      reset.current = setTimeout(() => setStatus(null), 4000);
    }, REANNOUNCE_MS);
  };

  const [showSql, setShowSql] = useState(false);
  const sqlId = useId();
  const routesHeading = useId();
  const usedByHeading = useId();
  const sqlHeading = useId();

  return (
    <div data-testid="data-api-tab" className="flex min-w-0 flex-col gap-8">
      <section aria-labelledby={routesHeading} data-testid="api-routes" className="flex min-w-0 flex-col gap-3">
        <h2 id={routesHeading} className="type-h2 text-text-primary">
          {API_COPY.routesTitle}
        </h2>
        <p className="type-body text-text-secondary">{API_COPY.routesLead}</p>
        <p className="type-body text-text-secondary">{API_COPY.routesPlaceholders}</p>
        {refused ? (
          <p data-testid="api-routes-unavailable" className="type-body text-text-primary">
            {API_COPY.routesUnavailable}
          </p>
        ) : null}
        {served ? null : (
          <div data-testid="api-routes-brick-off" className="flex min-w-0 flex-wrap items-center gap-3">
            <p className="type-body text-text-primary">{API_COPY.routesBrickOff}</p>
            <Button size="dense" icon={PuzzlePieceIcon} onClick={() => onOpenBrick(DATA_TABLES_BRICK)}>
              {DATA_COPY.openBrick}
            </Button>
          </div>
        )}
        <ul aria-label={API_COPY.routesLabel(name)} className="flex min-w-0 flex-col gap-4">
          {routes.map((route) => (
            <li
              key={`${route.method} ${route.path}`}
              data-testid={`api-route-${route.operation}`}
              className="flex min-w-0 flex-col gap-2 rounded-md elev-1 p-3"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                <span className="type-mono text-text-primary">
                  <span className="type-label">{route.method}</span> {route.path}
                </span>
                <span className="min-w-0 flex-1 type-caption text-text-secondary">{API_COPY.purpose[route.operation]}</span>
                <Button size="dense" icon={CopyIcon} aria-label={API_COPY.copyLabel(route.method, route.path)} onClick={() => void copy(route)}>
                  {API_COPY.copy}
                </Button>
              </div>
              <CodeBlock label={API_COPY.requestLabel(route.method, route.path)} code={route.request} />
            </li>
          ))}
        </ul>
        <p role="status" data-testid="api-copy-status" className="type-caption text-text-secondary">
          {status ? (status.ok ? API_COPY.copied(status.route.method, status.route.path) : API_COPY.copyFailed) : ""}
        </p>
      </section>

      <section aria-labelledby={usedByHeading} data-testid="api-used-by" className="flex min-w-0 flex-col gap-3">
        <h2 id={usedByHeading} className="type-h2 text-text-primary">
          {API_COPY.usedByTitle}
        </h2>
        <p className="type-body text-text-secondary">{API_COPY.usedByLead}</p>
        {usedBy.bricks.length === 0 && usedBy.workflows.length === 0 ? (
          <p data-testid="api-used-by-none" className="type-body text-text-primary">
            {API_COPY.usedByNone}
          </p>
        ) : (
          <ul className="flex min-w-0 flex-col gap-1">
            {usedBy.bricks.map((b) => (
              <li key={`brick:${b.id}`} data-testid={`api-used-by-brick-${b.id}`} className="flex min-w-0 items-center gap-2">
                <PuzzlePieceIcon size={16} aria-hidden="true" className="shrink-0 text-text-secondary" />
                <span className="type-caption text-text-secondary">{API_COPY.brickKind}</span>
                <Button variant="ghost" size="dense" aria-label={API_COPY.openBrick(b.name)} onClick={() => onOpenBrick(b.id)}>
                  {b.name}
                </Button>
              </li>
            ))}
            {usedBy.workflows.map((w) => (
              <li key={`workflow:${w.id}`} data-testid={`api-used-by-workflow-${w.id}`} className="flex min-w-0 items-center gap-2">
                <FlowArrowIcon size={16} aria-hidden="true" className="shrink-0 text-text-secondary" />
                <span className="type-caption text-text-secondary">{API_COPY.workflowKind}</span>
                <Button
                  variant="ghost"
                  size="dense"
                  aria-label={API_COPY.openWorkflow(w.name)}
                  onClick={() => selectItem({ kind: "workflow", id: w.id }, "workflows")}
                >
                  {w.name}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby={sqlHeading} data-testid="api-sql" className="flex min-w-0 flex-col gap-3">
        <h2 id={sqlHeading} className="type-h2 text-text-primary">
          {API_COPY.sqlTitle}
        </h2>
        <p className="type-body text-text-secondary">{API_COPY.sqlLead}</p>
        {ddl === null ? (
          <p data-testid="api-sql-unavailable" className="type-body text-text-primary">
            {API_COPY.sqlUnavailable}
          </p>
        ) : (
          <>
            <div>
              <Button
                variant="secondary"
                size="dense"
                icon={showSql ? CaretDownIcon : CaretRightIcon}
                aria-expanded={showSql}
                aria-controls={showSql ? sqlId : undefined}
                onClick={() => setShowSql((open) => !open)}
              >
                {showSql ? API_COPY.hideSql : API_COPY.showSql}
              </Button>
            </div>
            {showSql ? (
              <div id={sqlId} data-testid="api-sql-code">
                <CodeBlock label={API_COPY.sqlLabel(name)} code={ddl} />
              </div>
            ) : null}
          </>
        )}
      </section>
    </div>
  );
}
