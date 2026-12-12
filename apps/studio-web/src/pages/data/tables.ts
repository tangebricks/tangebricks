import { WALLET_LEDGER_ID } from "../../navigation.ts";
import type { BlueprintState, CatalogBrickManifest, EntityDefinition } from "../../types.ts";

// Story 10.7 (EXPERIENCE.md Data; R7, R11): what the Data page lists, from the blueprint and the catalog alone. The
// project's tables are the ones its blueprint declares, then the workspace tables of the bricks that are on (the data
// browser lists only workspace tables). The immutable ledger tables, and the wallet ledger page when a wallet or usage
// brick is on, go under "System ledgers".

/**
 * The tables the data browser refuses to write in any environment. A copy of `IMMUTABLE_LEDGER_TABLES` in
 * packages/deploy/src/worker/data-browser.ts, which studio-web cannot import; a test keeps the two equal. The server
 * stays the authority: this only decides where the page lists a table.
 */
export const LEDGER_TABLES: ReadonlySet<string> = new Set([
  "credit_accounts",
  "credit_wallets",
  "credit_orders",
  "credit_ledger",
  "credit_action_costs",
  "wallet_balances",
  "wallet_ledger",
  "usage_events",
  "usage_rollups",
  "usage_meters",
  "meter_definitions",
  "meter_events",
  "meter_aggregates",
]);

/** The bricks whose ledgers the wallet ledger page reads (story 10.11). */
const WALLET_LEDGER_BRICKS = ["credit-wallet", "usage-metering", "metered-usage"];

/** The brick the wallet ledger's teaching state points to when none of them is on. */
export const WALLET_BRICK = "credit-wallet";

/** The brick that serves the tables a blueprint declares. */
export const DATA_TABLES_BRICK = "dynamic-entities";

type DataTableSource =
  | { kind: "blueprint" }
  | { kind: "brick"; brickId: string; brickName: string }
  | { kind: "ledger"; brickId: string; brickName: string }
  | { kind: "wallet-ledger" }
  | { kind: "unknown" };

export interface DataTableEntry {
  /** The table's name (its id in the path), or WALLET_LEDGER_ID. */
  id: string;
  source: DataTableSource;
}

export interface DataTables {
  tables: DataTableEntry[];
  ledgers: DataTableEntry[];
  /** Bricks that are on but missing from the catalog: their tables cannot be listed (the partial state). */
  missingBricks: string[];
  /** Whether the brick that serves declared tables is on. */
  dataTablesBrickOn: boolean;
}

function brickName(manifest: CatalogBrickManifest): string {
  return manifest.ui?.displayName ?? manifest.id;
}

/**
 * The Data page's list. `entities` are the blueprint's tables (while comparing, the compared state's plus the removed);
 * `brickIds` the bricks that are on.
 */
export function dataTables(entities: ReadonlyArray<{ name: string }>, brickIds: readonly string[], catalog: Record<string, CatalogBrickManifest>): DataTables {
  const tables: DataTableEntry[] = [];
  const ledgers: DataTableEntry[] = [];
  const seen = new Set<string>();
  for (const entity of entities) {
    if (seen.has(entity.name)) continue;
    seen.add(entity.name);
    tables.push({ id: entity.name, source: { kind: "blueprint" } });
  }
  const missingBricks: string[] = [];
  for (const brickId of brickIds) {
    const manifest = catalog[brickId];
    if (!manifest) {
      missingBricks.push(brickId);
      continue;
    }
    for (const { table } of manifest.workspaceData?.tables ?? []) {
      if (seen.has(table)) continue;
      seen.add(table);
      const owner = { brickId, brickName: brickName(manifest) };
      if (LEDGER_TABLES.has(table)) ledgers.push({ id: table, source: { kind: "ledger", ...owner } });
      else tables.push({ id: table, source: { kind: "brick", ...owner } });
    }
  }
  if (brickIds.some((id) => WALLET_LEDGER_BRICKS.includes(id))) ledgers.unshift({ id: WALLET_LEDGER_ID, source: { kind: "wallet-ledger" } });
  return { tables, ledgers, missingBricks, dataTablesBrickOn: brickIds.includes(DATA_TABLES_BRICK) };
}

/** The blueprint's tables the page shows: the project's, or while comparing, the compared state's plus the removed. */
export function pageEntities(projectState: BlueprintState | null, diff: { fromState: BlueprintState; toState: BlueprintState } | null): EntityDefinition[] {
  if (!diff) return projectState?.entities ?? [];
  const to = diff.toState.entities ?? [];
  const toNames = new Set(to.map((e) => e.name));
  return [...to, ...(diff.fromState.entities ?? []).filter((e) => !toNames.has(e.name))];
}

/** Where a table in the path came from; a name the page does not list is one found in the environment's database. */
export function findTable(list: DataTables, id: string): DataTableEntry {
  return list.tables.find((t) => t.id === id) ?? list.ledgers.find((t) => t.id === id) ?? { id, source: { kind: "unknown" } };
}
