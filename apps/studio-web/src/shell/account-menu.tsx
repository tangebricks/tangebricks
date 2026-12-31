import { EnvelopeSimpleIcon, IdentificationCardIcon, SignOutIcon, UserCircleIcon, UsersIcon } from "@phosphor-icons/react";
import { ACCOUNT_COPY } from "../copy/account.ts";
import { INVITE_COPY } from "../copy/settings.ts";
import type { StudioOrgRole } from "../types.ts";
import { Button } from "../ui/button.tsx";
import { Menu } from "../ui/menu.tsx";

// Story 7.14 (EXPERIENCE.md Shell; component-specs 7): the top bar's account menu. The avatar opens, top to bottom: a
// header naming who is signed in (name, email, and their role in the current org; plain text, as there is no profile
// page yet), "Switch org" with the user's orgs and their role in each (story 7.7), Members (story 11.16: it opens
// Settings on its Members section), then a separator and Sign out. Story 11.16 adds the signed-in person's open invites
// as a group ("Join Acme", with the role and who invited them); choosing one opens it, to accept or decline. Props
// only: the shell passes the user, the invites, and runs the actions.

export interface AccountOrg {
  id: string;
  name: string;
  /** The user's role in it, as a word ("Owner", "Viewer"). */
  role: string;
}

export interface AccountMenuProps {
  /** Who is signed in, for the header and the trigger's name. */
  userName: string;
  email: string;
  orgs: AccountOrg[];
  activeOrgId: string | null;
  onSwitchOrg: (orgId: string) => void;
  onSignOut: () => void;
  /** Opens Settings on its Members section. */
  onOpenMembers: () => void;
  /** Opens the person's own account page (story 16.8). */
  onOpenAccount?: () => void;
  /** The signed-in person's open invites (story 11.16). */
  invites?: AccountInvite[];
  onOpenInvite?: (inviteId: string) => void;
}

interface AccountInvite {
  id: string;
  orgName: string;
  role: StudioOrgRole;
  invitedByName: string | null;
}

/** The header's lines under the name: the email, and the role in the current org ("Owner in Acme"). */
export function accountHeaderLines(email: string, activeOrg: AccountOrg | undefined): string[] {
  const lines: string[] = [];
  if (email) lines.push(email);
  if (activeOrg) lines.push(`${activeOrg.role} in ${activeOrg.name}`);
  return lines;
}

export function AccountMenu({
  userName,
  email,
  orgs,
  activeOrgId,
  onSwitchOrg,
  onSignOut,
  onOpenMembers,
  onOpenAccount,
  invites = [],
  onOpenInvite,
}: AccountMenuProps) {
  const activeOrg = orgs.find((org) => org.id === activeOrgId);
  const inviteGroup =
    invites.length > 0
      ? [
          {
            group: INVITE_COPY.menuGroup,
            items: invites.map((invite) => ({
              label: INVITE_COPY.menuItem(invite.orgName),
              description: INVITE_COPY.menuDetail(invite.role, invite.invitedByName),
              icon: EnvelopeSimpleIcon,
              status: "info" as const,
              onSelect: () => onOpenInvite?.(invite.id),
              testId: `account-invite-${invite.id}`,
            })),
          },
          { separator: true as const, key: "after-invites" },
        ]
      : [];
  return (
    <Menu
      align="end"
      trigger={
        <Button
          variant="ghost"
          iconOnly
          icon={UserCircleIcon}
          aria-label={INVITE_COPY.triggerLabel(userName, invites.length)}
          data-testid="account-menu-trigger"
        />
      }
      items={[
        { header: userName, lines: accountHeaderLines(email, activeOrg), testId: "account-menu-header" },
        { separator: true, key: "after-header" },
        ...inviteGroup,
        {
          radioGroup: "Switch org",
          value: activeOrgId ?? "",
          onValueChange: (orgId) => {
            if (orgId !== activeOrgId) onSwitchOrg(orgId);
          },
          options: orgs.map((org) => ({ value: org.id, label: org.name, description: org.role, testId: `account-org-${org.id}` })),
        },
        { label: "Members", icon: UsersIcon, onSelect: onOpenMembers, testId: "account-members" },
        ...(onOpenAccount ? [{ label: ACCOUNT_COPY.menuItem, icon: IdentificationCardIcon, onSelect: onOpenAccount, testId: "account-own" }] : []),
        { separator: true, key: "before-sign-out" },
        { label: "Sign out", icon: SignOutIcon, onSelect: onSignOut, testId: "account-sign-out" },
      ]}
    />
  );
}
