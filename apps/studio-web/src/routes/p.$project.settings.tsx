import { createFileRoute } from "@tanstack/react-router";
import { correctSearch, settingsSearchSchema } from "../navigation.ts";
import { StudioRoutePage } from "../pages/_shared/studio-route.tsx";
import { SettingsPage } from "../pages/settings/index.tsx";

// `/p/$project/settings` (story 11.16): the Settings page, on the section `section` names (Members when omitted; AD-2).
// The page is src/pages/settings.
export const Route = createFileRoute("/p/$project/settings")({
  validateSearch: settingsSearchSchema,
  beforeLoad: correctSearch(settingsSearchSchema),
  component: SettingsRoute,
});

function SettingsRoute() {
  const { project } = Route.useParams();
  const search = Route.useSearch();
  return (
    <StudioRoutePage nav="settings" project={project} selection={null} search={search}>
      <SettingsPage />
    </StudioRoutePage>
  );
}
