import type { ReactNode } from "react";
import { CONNECTIONS_COPY } from "../../copy/connections.ts";
import type { DescribedError } from "../../copy/errors.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { Dialog } from "../../ui/dialog.tsx";

// Story 11.10 (component-specs 12): the confirm of a destructive action on the Connections page (delete a secret, delete
// a connection, disconnect Cloudflare). It names the object and the consequence; unlike the plain ConfirmDialog it stays
// open while the API answers, and a refusal shows in it, so nothing looks done before it is.

export interface ConnectionsConfirmProps {
  open: boolean;
  testId: string;
  confirmTestId: string;
  title: string;
  consequence: string;
  /** More of the consequence (the bricks and steps a secret is bound to). */
  children?: ReactNode;
  confirmLabel: string;
  failedTitle: string;
  pending: boolean;
  failure: DescribedError | null;
  onConfirm: () => void;
  onClose: () => void;
}

export function ConnectionsConfirm({
  open,
  testId,
  confirmTestId,
  title,
  consequence,
  children,
  confirmLabel,
  failedTitle,
  pending,
  failure,
  onConfirm,
  onClose,
}: ConnectionsConfirmProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={title}
      description={consequence}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {CONNECTIONS_COPY.cancel}
          </Button>
          <Button variant="danger" data-testid={confirmTestId} loading={pending} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div data-testid={testId} className="flex min-w-0 flex-col gap-3">
        {children}
        {failure ? (
          <div role="alert">
            <Callout variant="danger" title={failedTitle} {...(failure.details ? { details: failure.details } : {})}>
              {failure.text}
            </Callout>
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}
