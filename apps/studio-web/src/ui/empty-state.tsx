import type { Icon } from "@phosphor-icons/react";
import { Button } from "./button.tsx";
import { cn } from "./lib/utils.ts";
import { ExternalLink } from "./link.tsx";

// Empty state (component-specs 14; EXPERIENCE.md teaching empty states): one sentence on what this place is for, one
// sentence on what to do, one primary action, and an optional "Learn how" link. No illustration. Each empty state
// teaches its concept, so the two sentences come from the page.

interface EmptyStateAction {
  /** Verb first ("Add a data table"). */
  label: string;
  icon?: Icon;
  onClick: () => void;
  /** Disables the action and shows why (a viewer, a read-only environment). */
  disabledReason?: string;
}

export interface EmptyStateProps {
  /** What this place is for ("Data tables hold the records your workflows read and write."). */
  title: string;
  /** What to do ("Add a table, then connect a step to it."). */
  body: string;
  /** The one primary action. */
  action: EmptyStateAction;
  /** An absolute URL to the docs on this concept; shown as "Learn how". */
  learnHref?: string;
  /** Layout classes only. */
  className?: string;
}

export function EmptyState({ title, body, action, learnHref, className }: EmptyStateProps) {
  const reason = action.disabledReason;
  return (
    <div data-slot="empty-state" className={cn("flex min-w-0 flex-col items-center gap-2 px-6 py-8 text-center", className)}>
      <p className="max-w-inspector-max type-h2 text-text-primary">{title}</p>
      <p className="max-w-inspector-max type-body text-text-secondary">{body}</p>
      <div className="mt-2 flex flex-wrap items-center justify-center gap-4">
        <Button variant="primary" icon={action.icon} onClick={action.onClick} disabled={Boolean(reason)} disabledReason={reason ?? ""}>
          {action.label}
        </Button>
        {learnHref ? <ExternalLink href={learnHref}>Learn how</ExternalLink> : null}
      </div>
    </div>
  );
}
