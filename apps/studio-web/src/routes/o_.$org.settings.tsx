import { createFileRoute } from "@tanstack/react-router";
import { correctSearch, ownSearchSchema } from "../navigation.ts";
import { OrganizationPage } from "../pages/account/organization.tsx";
import { RequireUser } from "../pages/_shared/studio-route.tsx";
import { staysWithoutUser, useLeaving } from "../shell/deleted.ts";

// `/o/$org/settings` (story 16.8): an organization's own page, outside the shell (`o_`: not under the layout of `/o/$org`),
// so that it is the same on a phone and without a project.
export const Route = createFileRoute("/o_/$org/settings")({
  validateSearch: ownSearchSchema,
  beforeLoad: correctSearch(ownSearchSchema),
  component: OrganizationRoute,
});

function OrganizationRoute() {
  const { org } = Route.useParams();
  const { go } = Route.useSearch();
  const leaving = useLeaving((s) => staysWithoutUser(s.leaving));
  return (
    <RequireUser stay={leaving}>
      <OrganizationPage key={org} orgId={org} {...(go ? { go } : {})} />
    </RequireUser>
  );
}
