import type { MonitorWindow } from "../../navigation.ts";

// Story 11.9 (epic R8; EXPERIENCE.md Monitor: "Other pages deep-link here with filters already set"): the Monitor
// searches the pages link in with. Overview's failing workflows and Monitor's own Failing tab open Runs filtered to a
// workflow's failed runs. (A run opens Logs filtered to it through the store's openRunInMonitor: the replay's Open in
// Monitor and the Data wallet ledger's Logs links. Runs has no run filter: the runs API lists by workflow, status,
// trigger and time.)

/** What a link to another page keeps (AD-2): the environment (Preview omitted) and the suggested change under review. */
export interface CarriedSearch {
  env?: "production";
  proposal?: string;
}

/** Monitor's Runs tab, filtered to one workflow's failed runs over `window` (kept in the URL when not the default). */
export function failedRunsSearch(carried: CarriedSearch, window: MonitorWindow, workflowId: string) {
  return {
    ...carried,
    ...(window !== "24h" ? { window } : {}),
    status: "failed" as const,
    workflow: workflowId,
    since: window,
  };
}
