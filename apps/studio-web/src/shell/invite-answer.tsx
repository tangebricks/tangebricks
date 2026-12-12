import { useState } from "react";
import type { ReactNode } from "react";
import { StudioApiError } from "../api.ts";
import { describeError } from "../copy/errors.ts";
import { INVITE_COPY } from "../copy/settings.ts";
import { useAnswerInvite, useMyInvites } from "../data/members.ts";
import type { StudioOrgRole } from "../types.ts";
import { toast } from "../ui/toast.tsx";
import { InviteDialog } from "./invite-dialog.tsx";

// Story 11.16, moved here by story 12.15 so the desktop account menu and the phone's share it: the signed-in person's
// open invites, and the dialog one opens in to accept (join the org) or decline. An accept that the server refuses
// because the invite changed role keeps the dialog open on the new role; any other failure closes it with a toast.

interface OpenInvite {
  id: string;
  orgName: string;
  role: StudioOrgRole;
  invitedByName: string | null;
}

export interface InviteAnswer {
  invites: OpenInvite[];
  /** Opens one invite's dialog (or closes it, with null). */
  open: (inviteId: string | null) => void;
  /** The dialog of the open invite, or null; render it once, anywhere. */
  dialog: ReactNode;
}

export function useInviteAnswer(): InviteAnswer {
  const myInvites = useMyInvites(true);
  const answerInvite = useAnswerInvite();
  const [openInviteId, setOpenInviteId] = useState<string | null>(null);
  // Story 11.16 review: the invite changed to another role while open; the dialog stays, showing the new role.
  const [changedInviteId, setChangedInviteId] = useState<string | null>(null);
  const openInvite = myInvites.data?.find((invite) => invite.id === openInviteId) ?? null;
  const open = (inviteId: string | null) => {
    setChangedInviteId(null);
    setOpenInviteId(inviteId);
  };
  const answer = (choice: "accept" | "decline") => {
    if (!openInvite) return;
    answerInvite.mutate(
      { inviteId: openInvite.id, orgId: openInvite.orgId, role: openInvite.role, answer: choice },
      {
        onSuccess: (joinOrg) => {
          open(null);
          void toast(choice === "accept" ? INVITE_COPY.joined(openInvite.orgName) : INVITE_COPY.declined(openInvite.orgName));
          joinOrg?.();
        },
        onError: (error) => {
          if (error instanceof StudioApiError && error.code === "INVITE_CHANGED") {
            // The invites query refetches on settle; the dialog then shows the new role and a note.
            setChangedInviteId(openInvite.id);
            return;
          }
          open(null);
          void toast(describeError(error).text, { tone: "error" });
        },
      },
    );
  };
  const dialog = openInvite ? (
    <InviteDialog
      orgName={openInvite.orgName}
      role={openInvite.role}
      invitedByName={openInvite.invitedByName}
      answering={answerInvite.isPending ? (answerInvite.variables?.answer ?? null) : null}
      onAnswer={answer}
      onClose={() => open(null)}
      changed={changedInviteId === openInvite.id}
    />
  ) : null;
  return { invites: myInvites.data ?? [], open, dialog };
}
