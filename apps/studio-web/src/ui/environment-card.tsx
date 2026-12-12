import type { Icon } from "@phosphor-icons/react";
import { useId } from "react";
import { Button } from "./button.tsx";
import { FOCUS_RING, HOVER_MOTION, cn } from "./lib/utils.ts";
import { StatusDot } from "./tag.tsx";
import type { Status } from "./tag.tsx";

// Environment card (component-specs 9; EXPERIENCE.md Deploys; story 11.1). One environment on the Deploys page: its
// icon tile and name, a line on what it is for, its health as a dot and a word, the revision it runs in large mono, a
// meta line (when it was deployed, whether changes are not live yet) and its actions. The whole card is one click target
// (an invisible button over the card, named by the environment) that shows the environment; the shown one is lit (the
// elev-lit token). Actions sit above the click target. It reads nothing from the store; the page passes the face and the
// callbacks.

export interface EnvironmentCardAction {
  label: string;
  icon?: Icon;
  onClick: () => void;
  /** Disables the action and says why. */
  disabledReason?: string | null;
  testId?: string;
}

export interface EnvironmentCardProps {
  name: string;
  /** One line on what the environment is for. */
  purpose?: string;
  icon: Icon;
  /** The health dot's colour and its word ("Healthy", "Not deployed"); the word is required, so colour is never alone. */
  health: { status: Status; word: string };
  /** The revision it runs ("r12"), or the word for none. */
  revision: string;
  /** False when the environment runs nothing: the revision word is muted. */
  live: boolean;
  /** The revision's label for assistive technology ("Revision"). */
  revisionLabel: string;
  /** Short facts under the revision, joined by a dot ("Deployed 5 min ago", "3 changes not live"). */
  meta: string[];
  /** The environment shown: lit. */
  selected?: boolean;
  /** The whole-card click: shows the environment. */
  onOpen?: () => void;
  /** At most two actions ("Deploy to Preview", "Roll back"), above the card's click target. */
  actions?: EnvironmentCardAction[];
  testId?: string;
  revisionTestId?: string;
  healthTestId?: string;
  /** Layout classes only. */
  className?: string;
}

export function EnvironmentCard({
  name,
  purpose,
  icon: IconComponent,
  health,
  revision,
  live,
  revisionLabel,
  meta,
  selected = false,
  onOpen,
  actions = [],
  testId,
  revisionTestId,
  healthTestId,
  className,
}: EnvironmentCardProps) {
  const nameId = useId();
  const purposeId = useId();
  const healthId = useId();
  const revisionId = useId();
  const shown = actions.slice(0, 2);

  return (
    <div
      data-slot="environment-card"
      data-testid={testId}
      data-selected={selected ? "true" : "false"}
      data-health={health.status}
      onClick={onOpen}
      className={cn(
        "relative flex h-full min-w-0 flex-col gap-3 rounded-md p-4",
        selected ? "elev-lit" : "elev-1",
        onOpen && !selected && "cursor-pointer hover:elev-2",
        HOVER_MOTION,
        className,
      )}
    >
      {onOpen ? (
        <button
          type="button"
          data-slot="environment-card-open"
          aria-labelledby={nameId}
          aria-describedby={`${healthId} ${revisionId}`}
          aria-current={selected ? "true" : undefined}
          onClick={(e) => {
            e.stopPropagation();
            onOpen();
          }}
          className={cn("absolute inset-0 cursor-pointer rounded-md", FOCUS_RING)}
        />
      ) : null}

      <div className="flex min-w-0 items-center gap-2.5">
        <span
          aria-hidden="true"
          className={cn(
            "flex size-8 shrink-0 items-center justify-center rounded ring-1",
            selected ? "bg-surface-4 text-text-primary ring-border-4" : "raised text-text-secondary ring-border-2",
          )}
        >
          <IconComponent size={16} />
        </span>
        <h3 id={nameId} className="min-w-0 flex-1 truncate type-label text-text-primary" title={name}>
          {name}
        </h3>
        <span
          id={healthId}
          data-testid={healthTestId}
          data-slot="environment-health"
          className="inline-flex shrink-0 items-center gap-1.5 type-caption text-text-secondary"
        >
          <StatusDot status={health.status} />
          {health.word}
        </span>
      </div>

      {purpose ? (
        <p id={purposeId} className="type-caption text-text-secondary">
          {purpose}
        </p>
      ) : null}

      <p id={revisionId} className="flex min-w-0 flex-col gap-0.5">
        <span className="sr-only">{revisionLabel} </span>
        <span data-testid={revisionTestId} className={cn("type-mono-stat tabular-nums", live ? "text-text-primary" : "text-text-muted")}>
          {revision}
        </span>
      </p>

      {meta.length > 0 ? (
        <p data-slot="environment-meta" className="type-caption text-text-secondary">
          {meta.join(" · ")}
        </p>
      ) : null}

      {shown.length > 0 ? (
        <span className="relative z-10 mt-auto flex min-w-0 flex-wrap items-center gap-2 pt-1" onClick={(e) => e.stopPropagation()}>
          {shown.map((action) => (
            <Button
              key={action.label}
              size="dense"
              icon={action.icon}
              onClick={action.onClick}
              data-testid={action.testId}
              disabled={Boolean(action.disabledReason)}
              disabledReason={action.disabledReason ?? ""}
            >
              {action.label}
            </Button>
          ))}
        </span>
      ) : null}
    </div>
  );
}
