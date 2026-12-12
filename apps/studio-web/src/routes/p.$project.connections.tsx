import { createFileRoute } from "@tanstack/react-router";
import { correctSearch, pageSearchSchema } from "../navigation.ts";
import { StudioRoutePage } from "../pages/_shared/studio-route.tsx";
import { ConnectionsPage } from "../pages/connections/index.tsx";

// `/p/$project/connections` (AD-2; story 11.10): the Cloudflare account, the secrets and the app connections. The page is
// src/pages/connections; Deploys holds the environment cards and the deploy history.
export const Route = createFileRoute("/p/$project/connections")({
  validateSearch: pageSearchSchema,
  beforeLoad: correctSearch(pageSearchSchema),
  component: ConnectionsRoute,
});

function ConnectionsRoute() {
  const { project } = Route.useParams();
  const search = Route.useSearch();
  return (
    <StudioRoutePage nav="connections" project={project} selection={null} search={search}>
      <ConnectionsPage />
    </StudioRoutePage>
  );
}
