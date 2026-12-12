import { createFileRoute, useParams } from "@tanstack/react-router";
import { bricksSearchSchema, correctBricksSearch } from "../navigation.ts";
import { StudioRoutePage } from "../pages/_shared/studio-route.tsx";
import { BricksPage } from "../pages/bricks/index.tsx";

// `/p/$project/bricks` and `/p/$project/bricks/$brickId` (the selected brick, AD-2). Search (story 10.1): `tab`
// (catalog, imported; In your app when omitted), `q`, `category` and `experimental=1`; story 10.5: `panel` (about,
// upgrades; Settings when omitted), the open brick's inspector tab, dropped without a brick. The page is src/pages/bricks.
export const Route = createFileRoute("/p/$project/bricks")({
  validateSearch: bricksSearchSchema,
  beforeLoad: correctBricksSearch,
  component: BricksRoute,
});

function BricksRoute() {
  const { project } = Route.useParams();
  const { brickId } = useParams({ strict: false });
  const search = Route.useSearch();
  return (
    <StudioRoutePage nav="bricks" project={project} selection={brickId ? { kind: "brick", id: brickId } : null} search={search}>
      <BricksPage />
    </StudioRoutePage>
  );
}
