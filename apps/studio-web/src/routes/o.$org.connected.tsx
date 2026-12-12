import { createFileRoute } from "@tanstack/react-router";
import { connectedSearchSchema, correctSearch } from "../navigation.ts";
import { StudioRoutePage } from "../pages/_shared/studio-route.tsx";
import { ConnectedAppsPage } from "../pages/connected/index.tsx";

// `/o/$org/connected` (AD-2): existing apps on bricks, an org-level page. Story 11.19: the selected app (`app`) and its
// traffic window (`window`) are the search; the page is src/pages/connected.
export const Route = createFileRoute("/o/$org/connected")({
  validateSearch: connectedSearchSchema,
  beforeLoad: correctSearch(connectedSearchSchema),
  component: ConnectedRoute,
});

function ConnectedRoute() {
  const { org } = Route.useParams();
  const search = Route.useSearch();
  return (
    <StudioRoutePage nav="connected" org={org} selection={null} search={search}>
      <ConnectedAppsPage />
    </StudioRoutePage>
  );
}
