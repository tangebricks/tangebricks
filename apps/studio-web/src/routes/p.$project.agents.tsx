import { createFileRoute } from "@tanstack/react-router";
import { agentsSearchSchema, correctSearch } from "../navigation.ts";
import { StudioRoutePage } from "../pages/_shared/studio-route.tsx";
import { AgentsPage } from "../pages/agents/index.tsx";

// `/p/$project/agents` (story 11.13): the agents connected to the project, active ones or, with `show=revoked`, the
// revoked ones (AD-2). The page is src/pages/agents.
export const Route = createFileRoute("/p/$project/agents")({
  validateSearch: agentsSearchSchema,
  beforeLoad: correctSearch(agentsSearchSchema),
  component: AgentsRoute,
});

function AgentsRoute() {
  const { project } = Route.useParams();
  const search = Route.useSearch();
  return (
    <StudioRoutePage nav="agents" project={project} selection={null} search={search}>
      <AgentsPage />
    </StudioRoutePage>
  );
}
