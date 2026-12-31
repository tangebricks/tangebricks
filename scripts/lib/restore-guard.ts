import type { LedgerEntry } from "../../packages/deploy/src/provisioner/index.ts";

/** Whether a drill may restore this D1 database: only in its data-restore phase, and only the one the run made for it. */
export function mayRestore(p: { phase: string; entries: readonly LedgerEntry[]; databaseName: string; databaseId: string }): boolean {
  return (
    p.phase === "data-restore" &&
    p.entries.some((e) => e.kind === "d1_database" && e.status !== "removed" && e.name === p.databaseName && e.id === p.databaseId)
  );
}
