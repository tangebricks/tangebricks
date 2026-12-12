import type { Icon } from "@phosphor-icons/react";
import { ArrowLeftIcon, CaretRightIcon, CheckIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { FOCUS_RING, HOVER_MOTION, cn } from "../lib/utils.ts";

// Trigger chooser (EXPERIENCE.md Workflows: an empty workflow shows 'Choose a trigger', with the 5 trigger kinds
// explained; story 9.5). A list of kinds, each an icon, a name and one line on when it starts the workflow. A kind with
// choices (an event, from the events the project's bricks declare) opens its list in place, with a way back. Used as
// the card on an empty canvas and inside the header's 'Change the trigger' popover. Props only: the page passes the
// kinds, the choices and what picking does.

interface TriggerChooserKind {
  id: string;
  name: string;
  /** One line: when this kind starts the workflow. */
  line: string;
  icon: Icon;
  /** Picking this kind first lists these choices (an event's declared events); without it, picking is immediate. */
  choices?: TriggerChooserChoice[];
}

interface TriggerChooserChoice {
  id: string;
  name: string;
  /** Where it comes from (a brick's name). */
  source: string;
}

export interface TriggerChooserProps {
  /** Names the list for assistive technology ("Trigger kinds"). */
  label: string;
  kinds: TriggerChooserKind[];
  /** The kind the workflow has now, marked Current; null for a workflow without a trigger step. */
  current?: string | null;
  /** The word for the current kind's mark ("Current"). */
  currentWord: string;
  /** A kind was picked, with the choice for a kind that has choices. */
  onPick: (kind: string, choice?: string) => void;
  /** The heading over a kind's choices ("Events your bricks declare"), its list's name and the way back. */
  choicesHeading: string;
  choicesLabel: string;
  back: string;
  /** What a kind with no choices says (no turned-on brick declares an event). */
  choicesEmpty: string;
  /** Why nothing can be picked now (a viewer, a replay, a change saving); shown above the list. */
  disabledReason?: string | null;
  testId?: string;
}

const ROW = cn(
  "flex w-full min-w-0 items-center gap-3 rounded-md px-3 py-2 text-left",
  HOVER_MOTION,
  FOCUS_RING,
  "enabled:hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-60",
);

export function TriggerChooser({
  label,
  kinds,
  current = null,
  currentWord,
  onPick,
  choicesHeading,
  choicesLabel,
  back,
  choicesEmpty,
  disabledReason = null,
  testId,
}: TriggerChooserProps) {
  const [open, setOpen] = useState<string | null>(null);
  const disabled = Boolean(disabledReason);
  const opened = kinds.find((kind) => kind.id === open && kind.choices);

  if (opened) {
    const choices = opened.choices ?? [];
    return (
      <div data-testid={testId} data-open={opened.id} className="flex min-w-0 flex-col gap-2">
        <button
          type="button"
          data-testid={testId ? `${testId}-back` : undefined}
          onClick={() => setOpen(null)}
          className={cn(ROW, "w-auto self-start py-1 type-caption text-text-secondary")}
        >
          <ArrowLeftIcon size={14} aria-hidden="true" className="shrink-0" />
          {back}
        </button>
        <p className="type-label text-text-primary">{choicesHeading}</p>
        {disabledReason ? <p className="type-caption text-text-secondary">{disabledReason}</p> : null}
        {choices.length === 0 ? (
          <p data-testid={testId ? `${testId}-empty` : undefined} className="type-body text-text-secondary">
            {choicesEmpty}
          </p>
        ) : (
          <ul aria-label={choicesLabel} className="flex min-w-0 flex-col gap-0.5">
            {choices.map((choice) => (
              <li key={choice.id}>
                <button
                  type="button"
                  disabled={disabled}
                  data-testid={testId ? `${testId}-choice-${choice.id}` : undefined}
                  onClick={() => onPick(opened.id, choice.id)}
                  className={ROW}
                >
                  <opened.icon size={16} aria-hidden="true" className="shrink-0 text-text-secondary" />
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate type-body text-text-primary">{choice.name}</span>
                    <span className="truncate type-caption text-text-secondary">{choice.source}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  }

  return (
    <div data-testid={testId} className="flex min-w-0 flex-col gap-2">
      {disabledReason ? <p className="type-caption text-text-secondary">{disabledReason}</p> : null}
      <ul aria-label={label} className="flex min-w-0 flex-col gap-0.5">
        {kinds.map((kind) => {
          const isCurrent = kind.id === current;
          return (
            <li key={kind.id}>
              <button
                type="button"
                disabled={disabled}
                data-testid={testId ? `${testId}-kind-${kind.id}` : undefined}
                aria-current={isCurrent ? "true" : undefined}
                onClick={() => (kind.choices ? setOpen(kind.id) : onPick(kind.id))}
                className={ROW}
              >
                <kind.icon size={16} aria-hidden="true" className="shrink-0 text-text-secondary" />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate type-body text-text-primary">{kind.name}</span>
                  <span className="type-caption text-text-secondary">{kind.line}</span>
                </span>
                {isCurrent ? (
                  <span className="inline-flex shrink-0 items-center gap-1 type-caption text-text-secondary">
                    <CheckIcon size={12} aria-hidden="true" />
                    {currentWord}
                  </span>
                ) : null}
                {kind.choices ? <CaretRightIcon size={14} aria-hidden="true" className="shrink-0 text-text-muted" /> : null}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
