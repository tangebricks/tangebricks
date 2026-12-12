import { createFileRoute } from "@tanstack/react-router";
import { ProjectFrame, RequireUser } from "../pages/_shared/studio-route.tsx";

// `/p/$project` (AD-2): a project's pages, in today's legacy shell until the new shell (7.7).
export const Route = createFileRoute("/p/$project")({
  component: ProjectLayout,
});

function ProjectLayout() {
  const { project } = Route.useParams();
  return (
    <RequireUser>
      <ProjectFrame project={project} />
    </RequireUser>
  );
}
