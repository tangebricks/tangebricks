import { createFileRoute, useParams } from "@tanstack/react-router";
import { correctWorkflowsSearch, workflowsSearchSchema } from "../navigation.ts";
import { StudioRoutePage } from "../pages/_shared/studio-route.tsx";
import { LazyWorkflowsPage } from "../pages/workflows/lazy-page.tsx";
import type { StudioSelection } from "../types.ts";

// `/p/$project/workflows` and `/p/$project/workflows/$workflowId?step=<nodeId>` (the selected workflow and step,
// AD-2). Search: `drawer` (runs, logs), the structured logs facets (`logLevel`, `logBrick`, ...) and, story 9.8, the
// replayed run (`run`) and the runs drawer's filters (`runStatus`, `runTrigger`, `runSince`, only with `drawer=runs`). Story 9.1: the page
// is src/pages/workflows (the new shell's Workflows page), which mounts the legacy canvas inside it. Story 12.10: it loads
// in its own chunk (lazy-page.tsx), so React Flow never loads on the phone or any other page.
export const Route = createFileRoute("/p/$project/workflows")({
  validateSearch: workflowsSearchSchema,
  beforeLoad: correctWorkflowsSearch,
  component: WorkflowsRoute,
});

function WorkflowsRoute() {
  const { project } = Route.useParams();
  const { workflowId } = useParams({ strict: false });
  const search = Route.useSearch();
  const selection: StudioSelection | null = workflowId
    ? search.step
      ? { kind: "node", id: search.step, workflowId }
      : { kind: "workflow", id: workflowId }
    : null;
  return (
    <StudioRoutePage nav="workflows" project={project} selection={selection} search={search}>
      <LazyWorkflowsPage workflowId={workflowId ?? null} />
    </StudioRoutePage>
  );
}
