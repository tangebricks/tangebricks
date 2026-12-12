import { createFileRoute, useParams } from "@tanstack/react-router";
import { correctHistorySearch, historySearchSchema } from "../navigation.ts";
import { HistoryPage } from "../pages/history/index.tsx";
import { StudioRoutePage } from "../pages/_shared/studio-route.tsx";

// `/p/$project/history` and `/p/$project/history/$revision` (the selected revision, AD-2). Story 8.7: the History page,
// one timeline of changes and deploys. Search: `tab=audit` (story 11.17: an old `tab=retention` opens Settings'
// Retention section), the filters `author`, `type`, `since`, the revision
// compared with the selected one (`compare`) and a selected deploy (`deploy`).
export const Route = createFileRoute("/p/$project/history")({
  validateSearch: historySearchSchema,
  beforeLoad: correctHistorySearch,
  component: HistoryRoute,
});

function HistoryRoute() {
  const { project } = Route.useParams();
  const { revision } = useParams({ strict: false });
  const search = Route.useSearch();
  return (
    <StudioRoutePage nav="history" project={project} selection={revision ? { kind: "revision", id: revision } : null} search={search}>
      <HistoryPage project={project} revision={revision ?? null} search={search} />
    </StudioRoutePage>
  );
}
