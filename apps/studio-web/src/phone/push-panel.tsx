import { BellRingingIcon } from "@phosphor-icons/react";
import { useId } from "react";
import { PHONE_PUSH_COPY } from "../copy/phone.ts";
import { PushControl } from "../notifications/push-control.tsx";
import { useStudioStore } from "../store.ts";
import { Button } from "../ui/button.tsx";

// Story 12.11 (AD-8; EXPERIENCE.md Notifications phase 2): turning push on from the phone. "Notify me on this phone"
// opens 12.6's "Push notifications on this device" control inline: the on/off button (the only place the browser is
// asked for permission), the person's devices in the org with Remove, and, on an iPhone or iPad outside a home-screen
// app, the line saying to add Studio to the Home Screen first. It is inline, not a sheet or dialog: the route-tree guard
// allows no sheet on the phone. Its buttons carry `data-phone-action="push"`, the guard's narrow allowance: they change
// only which of this person's devices get notifications, never the project, so the phone stays read-only for the app.
// Story 12.15: under the control, a help line for Android phones that delay notifications to save battery.

/** The guard's allowance for the panel's own buttons. */
const PUSH_ACTION = { "data-phone-action": "push" } as const;

/** The org a project belongs to, from the signed-in person's project list; null until it is known. */
export function useProjectOrgId(project: string | null): string | null {
  return useStudioStore((s) => (project ? (s.projects.find((p) => p.project === project)?.orgId ?? null) : null));
}

/** "Notify me on this phone": opens and closes the panel it controls. */
export function PhonePushEntry({ open, controls, onToggle }: { open: boolean; controls: string; onToggle: () => void }) {
  return (
    <Button
      size="dense"
      variant="ghost"
      icon={BellRingingIcon}
      aria-expanded={open}
      aria-controls={controls}
      data-testid="phone-push-entry"
      {...PUSH_ACTION}
      onClick={onToggle}
    >
      {PHONE_PUSH_COPY.entry}
    </Button>
  );
}

export function PhonePushPanel({ id, orgId, onClose, testId }: { id: string; orgId: string; onClose: () => void; testId: string }) {
  const labelId = useId();
  return (
    <section id={id} aria-labelledby={labelId} data-testid={testId} className="flex min-w-0 flex-col gap-3 rounded-md elev-sunk p-3">
      <h2 id={labelId} className="sr-only">
        {PHONE_PUSH_COPY.entry}
      </h2>
      <PushControl orgId={orgId} phoneAction />
      <p data-testid="phone-push-android-help" className="type-caption text-text-secondary">
        {PHONE_PUSH_COPY.androidHelp}
      </p>
      <Button size="dense" variant="secondary" className="self-start" data-testid="phone-push-close" {...PUSH_ACTION} onClick={onClose}>
        {PHONE_PUSH_COPY.close}
      </Button>
    </section>
  );
}
