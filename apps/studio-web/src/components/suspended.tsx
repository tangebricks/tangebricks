import { useEffect } from "react";
import { SUSPENDED_COPY } from "../copy/auth.ts";
import { INVITE_COPY } from "../copy/settings.ts";
import { useSignOut } from "../pages/_shared/use-sign-out.ts";
import { useInviteAnswer } from "../shell/invite-answer.tsx";
import { useStudioStore } from "../store.ts";
import { ACCOUNT_COPY } from "../copy/account.ts";
import { Button } from "../ui/button.tsx";
import { Link } from "../ui/link.tsx";
import { Toaster, toast } from "../ui/toast.tsx";

/**
 * Story 16.7: in place of Studio for a suspended person. The server refuses everything else; this says why nothing works, how
 * to ask about it, and lets them sign out.
 */
export function Suspended() {
  const signOut = useSignOut();
  const user = useStudioStore((s) => s.user);
  if (!user) return null;
  const contact = user.suspended ? user.suspended.contact : user.suspendedOrgsContact;
  return (
    <main className="flex min-h-screen items-center justify-center bg-surface-0 px-4 py-10" data-testid="suspended">
      <div className="flex w-full max-w-sm flex-col gap-4 rounded-md p-5 elev-1">
        <h1 className="type-h2 text-text-primary">{user.suspended ? SUSPENDED_COPY.heading : SUSPENDED_COPY.orgsHeading}</h1>
        <p className="type-body text-text-secondary">{user.suspended ? SUSPENDED_COPY.lead : SUSPENDED_COPY.orgsLead}</p>
        <p className="type-body text-text-secondary">{SUSPENDED_COPY.apps}</p>
        {contact ? <p className="type-body wrap-anywhere text-text-secondary">{SUSPENDED_COPY.contact(contact)}</p> : null}
        {user.suspended ? null : (
          <>
            <Invites />
            <Link to="/account">{ACCOUNT_COPY.openAccount}</Link>
          </>
        )}
        <Button type="button" variant="primary" onClick={signOut}>
          {SUSPENDED_COPY.signOut}
        </Button>
      </div>
      <Toaster />
    </main>
  );
}

/** Only their organization is suspended: an invitation to another one still works. */
function Invites() {
  const { invites, open, dialog } = useInviteAnswer();
  return (
    <>
      {invites.map((invite) => (
        <Button key={invite.id} type="button" onClick={() => open(invite.id)}>
          {INVITE_COPY.menuItem(invite.orgName)}
        </Button>
      ))}
      {dialog}
    </>
  );
}

/** Tells a member once which of their organizations are missing from the list, and that nothing was deleted. */
export function useSuspendedOrgsNotice(): void {
  const names = useStudioStore((s) => (s.orgs.length > 0 ? (s.user?.suspendedOrgs ?? []).map((o) => o.name).join(", ") : ""));
  useEffect(() => {
    if (names) toast(SUSPENDED_COPY.orgsNotice(names), { description: SUSPENDED_COPY.orgsNoticeMore, tone: "error" });
  }, [names]);
}
