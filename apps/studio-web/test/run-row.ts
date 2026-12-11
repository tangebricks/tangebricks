// Story 13.4: a run's row in the Runs drawer, found by its run id. The row no longer shows the raw `run_` id, so tests
// find it by the list row's `data-row-id` instead of its accessible name.
import { waitFor } from "@testing-library/react";

/** The run's row under `root`, or null. */
export function queryRunRow(root: HTMLElement, runId: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(`[role="option"][data-row-id="${runId}"]`);
}

/** The run's row under `root`; throws when it is not there. */
export function runRow(root: HTMLElement, runId: string): HTMLElement {
  const row = queryRunRow(root, runId);
  if (!row) throw new Error(`No row for run ${runId}`);
  return row;
}

/** Waits for the run's row anywhere on the page. */
export function findRunRow(runId: string): Promise<HTMLElement> {
  return waitFor(() => runRow(document.body, runId));
}
