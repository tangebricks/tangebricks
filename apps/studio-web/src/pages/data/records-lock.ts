import { RECORDS_COPY } from "../../copy/data.ts";
import type { Permission } from "../../data/permissions.ts";
import type { StudioView } from "../../navigation.ts";
import { canvasLockReason } from "../../store.ts";
import type { CanvasLock } from "../../store.ts";

// Story 10.8 (EXPERIENCE.md State Patterns; AD-13; epic Boundaries): the one place that decides whether the Records tab
// may write, and why not. The server stays the authority (it refuses a production write, a viewer's write and a write to
// a brick or ledger table); this only decides what Studio offers. A replay, a comparison or a proposal preview on screen
// locks records too, as it locks every other change (the store's canvasLock, stories 9.8 and 9.9). A system ledger
// (story 10.11) is read-only in every environment and for every role, so its reason comes first.

export interface RecordsLockInput {
  environment: StudioView["environment"];
  /** `can("edit_records")` for the active role. */
  edit: Permission;
  /** A replay, a comparison or a proposal preview on screen (store `canvasLock`). */
  canvas: CanvasLock | null;
  /** The table as this environment's data store lists it; null when it is not there (yet). */
  table: { category: "entity" | "brick"; readOnly: boolean } | null;
  /** The brick that keeps the table, for a brick table's reason. */
  brickName?: string | null;
  /** A system ledger (story 10.11): never written from Studio, in any environment. */
  ledger?: boolean;
}

/** Why the records can't be changed here, or null when they can. */
export function recordsLockReason({ environment, edit, canvas, table, brickName, ledger }: RecordsLockInput): string | null {
  if (ledger) return RECORDS_COPY.lock.ledger(brickName ?? null);
  if (environment === "production") return RECORDS_COPY.lock.production;
  if (!edit.allowed) return edit.reason ?? RECORDS_COPY.lock.readOnly;
  if (canvas) return canvasLockReason(canvas);
  if (!table) return RECORDS_COPY.lock.notHere;
  if (table.category === "brick") return brickName ? RECORDS_COPY.lock.brick(brickName) : RECORDS_COPY.lock.readOnly;
  if (table.readOnly) return RECORDS_COPY.lock.readOnly;
  return null;
}
