import { createFileRoute } from "@tanstack/react-router";
import { correctSearch, deploysSearchSchema } from "../navigation.ts";
import { StudioRoutePage } from "../pages/_shared/studio-route.tsx";
import { DeploysPage } from "../pages/deploys/index.tsx";

// `/p/$project/deploys` (story 11.1): the environment cards and the deploy history of the environment in `env`
// (production, sandbox; Preview when omitted, AD-2). The page is src/pages/deploys.
export const Route = createFileRoute("/p/$project/deploys")({
  validateSearch: deploysSearchSchema,
  beforeLoad: correctSearch(deploysSearchSchema),
  component: DeploysRoute,
});

function DeploysRoute() {
  const { project } = Route.useParams();
  const search = Route.useSearch();
  return (
    <StudioRoutePage nav="deploys" project={project} selection={null} search={search}>
      <DeploysPage />
    </StudioRoutePage>
  );
}
