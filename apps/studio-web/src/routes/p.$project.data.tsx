import { createFileRoute, useParams } from "@tanstack/react-router";
import { correctDataSearch, dataSearchSchema } from "../navigation.ts";
import { StudioRoutePage } from "../pages/_shared/studio-route.tsx";
import { DataPage } from "../pages/data/index.tsx";

// `/p/$project/data` and `/p/$project/data/$table` (the selected data table, AD-2). Search (story 10.7): `tab` (fields,
// api; Records when omitted) and the Records workspace `ws`. An old link's `tab=schema|browser|ledger` and `browse` are
// corrected to the new page's place. The page is src/pages/data.
export const Route = createFileRoute("/p/$project/data")({
  validateSearch: dataSearchSchema,
  beforeLoad: correctDataSearch,
  component: DataRoute,
});

function DataRoute() {
  const { project } = Route.useParams();
  const { table } = useParams({ strict: false });
  const search = Route.useSearch();
  return (
    <StudioRoutePage nav="data" project={project} selection={table ? { kind: "entity", id: table } : null} search={search}>
      <DataPage />
    </StudioRoutePage>
  );
}
