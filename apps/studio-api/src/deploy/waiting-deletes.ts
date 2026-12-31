// Story 14.15: custom migrations that wait from an earlier plan and would delete or overwrite data. Whoever moves a sandbox later
// has not seen them, so a move asks for their names, and an approval of an agent's move calls them destructive.
import type { PersistedDeployedState } from "./deployed-state.ts";

export interface WithWaiting {
  deployedState: Pick<PersistedDeployedState, "pendingCustomMigrations">;
  plan: { d1: { destructiveWarnings: ReadonlyArray<{ migrationName: string; kind?: string }> } };
}

/** The plan's warnings are about tables and columns. This is about rows; a rebuilt table counts, as its rows may not be copied. */
const LOSES_ROWS = /\b(DELETE\s+FROM|REPLACE\s+INTO|OR\s+REPLACE|DROP\s+TABLE|UPDATE\b[\s\S]*?\bSET)\b/i;
const losesRows = (sql: string) => LOSES_ROWS.test(sql) || LOSES_ROWS.test(sql.replace(/\/\*[\s\S]*?\*\/|--[^\n]*/g, " "));

export function waitingDeletes({ deployedState, plan }: WithWaiting): string[] {
  // A required column without a default fails when there are rows; it deletes nothing.
  const warned = new Set(plan.d1.destructiveWarnings.filter((w) => w.kind !== "add_column_not_null").map((w) => w.migrationName));
  return (deployedState.pendingCustomMigrations ?? []).filter((m) => warned.has(m.name) || losesRows(m.sql)).map((m) => m.name);
}
