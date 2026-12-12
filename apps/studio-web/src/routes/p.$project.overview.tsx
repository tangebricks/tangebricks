import { createFileRoute } from "@tanstack/react-router";
import { correctSearch, overviewSearchSchema } from "../navigation.ts";
import { StudioRoutePage } from "../pages/_shared/studio-route.tsx";
import { OverviewPage } from "../pages/overview/index.tsx";

// `/p/$project/overview` (AD-2): the Overview. Story 8.8: the new page (src/pages/overview), where the app stands and
// what to do next.
export const Route = createFileRoute("/p/$project/overview")({
  validateSearch: overviewSearchSchema,
  beforeLoad: correctSearch(overviewSearchSchema),
  component: OverviewRoute,
});

function OverviewRoute() {
  const { project } = Route.useParams();
  const search = Route.useSearch();
  return (
    <StudioRoutePage nav="overview" project={project} selection={null} search={search}>
      <OverviewPage project={project} />
    </StudioRoutePage>
  );
}
