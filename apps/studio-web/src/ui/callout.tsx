import { CheckCircleIcon, InfoIcon, WarningIcon, WarningOctagonIcon } from "@phosphor-icons/react";
import type { Icon } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { Button } from "./button.tsx";
import { FOCUS_RING, HOVER_MOTION, cn } from "./lib/utils.ts";

// Callout, an inline message (component-specs 15): info, warn, danger or success, each with a title sentence, a body
// and an optional action. For read-only banners, blockers in the deploy plan and missing handlers; never decoration.
// The fill is a tint of at most 8% with a neutral hairline (no coloured border), and each variant has its own icon
// shape, so colour is never the only signal. A danger callout that reports a refusal may carry the raw code in a
// collapsed "Details" (AD-10), the same disclosure ErrorState uses.

type CalloutVariant = "info" | "warn" | "danger" | "success";

// Class names are written out in full so Tailwind finds them.
const VARIANT: Record<CalloutVariant, { icon: Icon; fill: string; iconColor: string }> = {
  info: { icon: InfoIcon, fill: "bg-status-info/8", iconColor: "text-status-info" },
  warn: { icon: WarningIcon, fill: "bg-status-warn/8", iconColor: "text-status-warn" },
  danger: { icon: WarningOctagonIcon, fill: "bg-status-danger/8", iconColor: "text-status-danger" },
  success: { icon: CheckCircleIcon, fill: "bg-status-ok/8", iconColor: "text-status-ok" },
};

export interface CalloutProps {
  variant: CalloutVariant;
  /** One sentence: what the user should know ("Nothing changes until you accept"). */
  title: string;
  /** More detail, in a sentence or two. */
  children?: ReactNode;
  /** One action that resolves it ("Add a Stripe key"). */
  action?: { label: string; icon?: Icon; onClick: () => void };
  /** The raw code (and what the server said), collapsed under "Details" for support; never shown on its own. */
  details?: string;
  /** Layout classes only. */
  className?: string;
}

export function Callout({ variant, title, children, action, details, className }: CalloutProps) {
  const { icon: IconComponent, fill, iconColor } = VARIANT[variant];
  return (
    <div
      data-slot="callout"
      data-variant={variant}
      className={cn("flex min-w-0 items-start gap-3 rounded-md p-3 ring-1 ring-border-2 ring-inset", fill, className)}
    >
      <IconComponent size={20} aria-hidden="true" className={cn("shrink-0", iconColor)} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="type-label text-text-primary">{title}</p>
        {children ? <div className="type-body text-text-secondary">{children}</div> : null}
        {details ? (
          <details data-slot="callout-details" className="min-w-0 type-caption text-text-secondary">
            <summary className={cn("w-fit cursor-pointer rounded-xs select-none hover:text-text-primary", HOVER_MOTION, FOCUS_RING)}>Details</summary>
            <code className="mt-2 block rounded elev-sunk px-2 py-1 type-mono break-all whitespace-pre-wrap text-text-secondary">{details}</code>
          </details>
        ) : null}
        {action ? (
          <Button size="dense" icon={action.icon} onClick={action.onClick} className="mt-2 self-start">
            {action.label}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
