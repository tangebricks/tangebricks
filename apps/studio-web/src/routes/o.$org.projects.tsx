import { createFileRoute } from "@tanstack/react-router";
import { correctSearch, projectsSearchSchema } from "../navigation.ts";
import { StudioRoutePage } from "../pages/_shared/studio-route.tsx";
import { ProjectsPage } from "../pages/projects/index.tsx";

// `/o/$org/projects` (AD-2): the org's project list, an org-level page. Story 11.18: Studio lands here after a project
// is deleted from Settings' Danger zone.
export const Route = createFileRoute("/o/$org/projects")({
  validateSearch: projectsSearchSchema,
  beforeLoad: correctSearch(projectsSearchSchema),
  component: ProjectsRoute,
});

function ProjectsRoute() {
  const { org } = Route.useParams();
  const search = Route.useSearch();
  return (
    <StudioRoutePage nav="projects" org={org} selection={null} search={search}>
      <ProjectsPage />
    </StudioRoutePage>
  );
}
