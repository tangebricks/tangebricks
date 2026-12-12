import { createFileRoute } from "@tanstack/react-router";
import { correctMonitorSearch, monitorSearchSchema } from "../navigation.ts";
import { StudioRoutePage } from "../pages/_shared/studio-route.tsx";
import { MonitorPage } from "../pages/monitor/index.tsx";

// `/p/$project/monitor` (story 11.6): the health cards of the environment in `env` over the window in `window` (7d; the
// last 24 hours when omitted), and the tab in `tab` (logs, failing; Runs when omitted) (AD-2). The page is
// src/pages/monitor.
export const Route = createFileRoute("/p/$project/monitor")({
  validateSearch: monitorSearchSchema,
  beforeLoad: correctMonitorSearch,
  component: MonitorRoute,
});

function MonitorRoute() {
  const { project } = Route.useParams();
  const search = Route.useSearch();
  return (
    <StudioRoutePage nav="monitor" project={project} selection={null} search={search}>
      <MonitorPage />
    </StudioRoutePage>
  );
}
