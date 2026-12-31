import { createFileRoute } from "@tanstack/react-router";
import { correctSearch, ownSearchSchema } from "../navigation.ts";
import { AccountPage } from "../pages/account/index.tsx";
import { RequireUser } from "../pages/_shared/studio-route.tsx";
import { staysWithoutUser, useLeaving } from "../shell/deleted.ts";

// `/account` (story 16.8): the signed-in person's own account, outside the shell. What was deleted is shown without a session.
export const Route = createFileRoute("/account")({
  validateSearch: ownSearchSchema,
  beforeLoad: correctSearch(ownSearchSchema),
  component: AccountRoute,
});

function AccountRoute() {
  const { go } = Route.useSearch();
  const leaving = useLeaving((s) => staysWithoutUser(s.leaving));
  return (
    <RequireUser stay={leaving}>
      <AccountPage {...(go ? { go } : {})} />
    </RequireUser>
  );
}
