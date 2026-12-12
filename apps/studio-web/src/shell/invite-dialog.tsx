import { INVITE_COPY } from "../copy/settings.ts";
import { Button } from "../ui/button.tsx";
import { Callout } from "../ui/callout.tsx";
import { Dialog } from "../ui/dialog.tsx";
import type { StudioOrgRole } from "../types.ts";

// Story 11.16: an invite to an organization, opened from the account menu. It names the org, the role and who invited
// them; Join accepts (the person becomes a member with that role) and Decline turns it down. Props only: the shell
// runs the answer.

export interface InviteDialogProps {
  orgName: string;
  role: StudioOrgRole;
  invitedByName: string | null;
  /** Which answer is being sent, if any. */
  answering: "accept" | "decline" | null;
  onAnswer: (answer: "accept" | "decline") => void;
  onClose: () => void;
  /** The invite changed to another role while it was open (the accept was refused); the role shown is the new one. */
  changed?: boolean;
}

export function InviteDialog({ orgName, role, invitedByName, answering, onAnswer, onClose, changed = false }: InviteDialogProps) {
  const busy = answering !== null;
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      title={INVITE_COPY.title(orgName)}
      description={INVITE_COPY.body(orgName, role, invitedByName)}
      footer={
        <>
          <Button
            variant="secondary"
            data-testid="invite-decline"
            loading={answering === "decline"}
            disabled={busy}
            disabledReason={INVITE_COPY.answering}
            onClick={() => onAnswer("decline")}
          >
            {INVITE_COPY.decline}
          </Button>
          <Button
            variant="primary"
            data-testid="invite-accept"
            loading={answering === "accept"}
            disabled={busy}
            disabledReason={INVITE_COPY.answering}
            onClick={() => onAnswer("accept")}
          >
            {INVITE_COPY.accept(orgName)}
          </Button>
        </>
      }
    >
      {changed ? (
        <Callout variant="warn" title={INVITE_COPY.changed(role)}>
          {INVITE_COPY.changedDetail}
        </Callout>
      ) : null}
    </Dialog>
  );
}
