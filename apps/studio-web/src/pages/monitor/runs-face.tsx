import { MONITOR_COPY } from "../../copy/monitor.ts";
import type { MonitorWindow } from "../../navigation.ts";
import { Link } from "../../ui/link.tsx";
import { failedRunsSearch } from "../_shared/monitor-links.ts";
import type { CarriedSearch } from "../_shared/monitor-links.ts";

// Story 11.7: what Monitor's Runs and Failing tabs share: the page's link context, a workflow's name, and the two links every run and failing workflow carries: to the run's replay on the canvas, and
// to the Runs tab filtered to a workflow's failed runs.

/** What a tab needs to list runs and link out of Monitor. */
export interface MonitorLinkContext {
  project: string;
  /** The environment in view, sent with the runs request (the runs API lists the project's runs whatever it is, for now). */
  env: "preview" | "production";
  /** Monitor's health window, which Failing lists over. */
  window: MonitorWindow;
  /** What a link to another page keeps (AD-2): the environment (Preview omitted) and the suggested change under review. */
  carried: CarriedSearch;
  /** The project's workflows, for their names and the workflow filter. */
  workflows: ReadonlyArray<{ id: string; name: string }>;
}

/** A workflow's name; "Unknown workflow" when the project's list doesn't have it (story 13.4: never its `wf_` id). */
export function workflowName(workflows: MonitorLinkContext["workflows"], workflowId: string): string {
  return workflows.find((w) => w.id === workflowId)?.name || MONITOR_COPY.runs.unknownWorkflow;
}

/** The Runs tab's search for one workflow's failed runs over Monitor's window (the window kept, as the counts are its). */
export function failedRunsSearchIn(context: MonitorLinkContext, workflowId: string) {
  return failedRunsSearch(context.carried, context.window, workflowId);
}

/**
 * "Replay", linking to a run's replay on the canvas (story 9.8's URL). Story 13.4: the run is named by its workflow and
 * when it started (`when`, empty when unknown), never by its `run_` id, which stays in the URL only.
 */
export function ReplayLink({ context, runId, workflowId, when }: { context: MonitorLinkContext; runId: string; workflowId: string; when: string }) {
  return (
    <Link
      to="/p/$project/workflows/$workflowId"
      params={{ project: context.project, workflowId }}
      search={{ ...context.carried, run: runId }}
      aria-label={MONITOR_COPY.runs.openRun(workflowName(context.workflows, workflowId), when)}
      data-testid={`monitor-run-link-${runId}`}
    >
      {MONITOR_COPY.runs.replay}
    </Link>
  );
}

/** A workflow's name, linking to the Runs tab filtered to its failed runs. */
export function FailedRunsLink({ context, workflowId, testId }: { context: MonitorLinkContext; workflowId: string; testId?: string }) {
  const name = workflowName(context.workflows, workflowId);
  return (
    <Link
      to="/p/$project/monitor"
      params={{ project: context.project }}
      search={failedRunsSearchIn(context, workflowId)}
      aria-label={MONITOR_COPY.failing.showRuns(name)}
      data-testid={testId}
    >
      {name}
    </Link>
  );
}
