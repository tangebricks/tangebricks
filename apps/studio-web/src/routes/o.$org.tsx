import { createFileRoute } from "@tanstack/react-router";
import { OrgFrame, RequireUser } from "../pages/_shared/studio-route.tsx";

// `/o/$org` (AD-2): an organization's own pages (connected projects belong to the org, not to one project).
export const Route = createFileRoute("/o/$org")({
  component: OrgLayout,
});

function OrgLayout() {
  const { org } = Route.useParams();
  return (
    <RequireUser>
      <OrgFrame org={org} />
    </RequireUser>
  );
}
