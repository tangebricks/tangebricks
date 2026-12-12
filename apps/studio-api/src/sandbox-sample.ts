// Story 8.11: the rows Try your app's sample request shows. The Data Browser's secret rule (packages/deploy's
// isSecretColumnName: its name patterns, plus the explicitly secret columns compared lower-cased, as
// handleDataBrowserRequest builds them) drops a secret column from every row, and at most SANDBOX_SAMPLE_ROW_LIMIT rows
// are shown, with `truncated` when the read found more.
import { isSecretColumnName } from "../../../packages/deploy/src/worker/data-browser.ts";

export const SANDBOX_SAMPLE_ROW_LIMIT = 20;

/** `rows` as read with a limit of SANDBOX_SAMPLE_ROW_LIMIT + 1, shaped for the answer. */
export function sandboxSampleRows(
  rows: ReadonlyArray<Record<string, unknown>>,
  secretColumns: Iterable<string>,
): { rows: Array<Record<string, unknown>>; truncated: boolean } {
  const explicit = new Set<string>();
  for (const column of secretColumns) {
    if (typeof column === "string" && column.trim()) explicit.add(column.trim().toLowerCase());
  }
  return {
    rows: rows
      .slice(0, SANDBOX_SAMPLE_ROW_LIMIT)
      .map((row) => Object.fromEntries(Object.entries(row).filter(([column]) => !isSecretColumnName(column, explicit)))),
    truncated: rows.length > SANDBOX_SAMPLE_ROW_LIMIT,
  };
}
