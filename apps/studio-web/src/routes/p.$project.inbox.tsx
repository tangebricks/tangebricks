import { createFileRoute, useParams } from "@tanstack/react-router";
import { correctSearch, inboxSearchSchema } from "../navigation.ts";
import { StudioRoutePage } from "../pages/_shared/studio-route.tsx";
import { InboxPage } from "../pages/inbox/index.tsx";

// `/p/$project/inbox` and `/p/$project/inbox/$itemId` (the selected item, its raw server id; AD-2). Search: `show=done`
// lists the accepted and rejected items (story 8.1); `filter=risky` only the items the server marks risky (story 8.4);
// `kind=suggestions|approvals` one kind of item (story 8.5).
export const Route = createFileRoute("/p/$project/inbox")({
  validateSearch: inboxSearchSchema,
  beforeLoad: correctSearch(inboxSearchSchema),
  component: InboxRoute,
});

function InboxRoute() {
  const { project } = Route.useParams();
  const { itemId } = useParams({ strict: false });
  const search = Route.useSearch();
  return (
    <StudioRoutePage nav="inbox" project={project} selection={null} item={itemId ?? ""} search={search}>
      <InboxPage
        project={project}
        itemId={itemId ?? null}
        show={search.show === "done" ? "done" : "pending"}
        filter={search.filter === "risky" ? "risky" : "all"}
        kind={search.kind === "suggestions" || search.kind === "approvals" ? search.kind : "all"}
      />
    </StudioRoutePage>
  );
}
