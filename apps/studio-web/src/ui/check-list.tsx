import { CheckCircleIcon, InfoIcon, WarningIcon, XCircleIcon } from "@phosphor-icons/react";
import type { Icon } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { Button } from "./button.tsx";
import { cn } from "./lib/utils.ts";
import { Tag } from "./tag.tsx";
import type { Status } from "./tag.tsx";

// Check list (story 11.3; EXPERIENCE.md Deploys, "Before you deploy"; Fix-it pattern): the checks a step runs before it
// goes ahead, in a sunk well. Each check is an icon whose shape matches its state, one sentence in plain words, the state
// as a word (so colour is never the only signal), an optional meta line (when it was last checked), an optional action
// that fixes it, and an optional inline fix under the sentence (a field to fill in). The caller words every check from
// an API answer; this component never decides whether something passed.

interface CheckListAction {
  label: string;
  icon?: Icon;
  onClick: () => void;
  /** Why the action can't run now; the button is disabled and says so. */
  disabledReason?: string | null;
  loading?: boolean;
  testId?: string;
}

export interface CheckListItem {
  id: string;
  /** ok: passed; danger: stops the step; warn: worth a look; info and neutral: nothing to do. */
  status: Status;
  /** The state as a word ("Ready", "Missing", "Checked"). */
  word: string;
  /** What the check found, in one sentence. */
  sentence: string;
  /** A second line, such as when it was checked. */
  meta?: string;
  action?: CheckListAction;
  /** An inline fix under the sentence (a field and its button). */
  fix?: ReactNode;
  testId?: string;
}

export interface CheckListProps {
  /** What the checks are for, for screen readers ("Before you deploy"). */
  label: string;
  items: readonly CheckListItem[];
  /** Layout classes only. */
  className?: string;
}

const ICON: Record<Status, { icon: Icon; color: string }> = {
  ok: { icon: CheckCircleIcon, color: "text-status-ok" },
  danger: { icon: XCircleIcon, color: "text-status-danger" },
  warn: { icon: WarningIcon, color: "text-status-warn" },
  info: { icon: InfoIcon, color: "text-status-info" },
  neutral: { icon: InfoIcon, color: "text-text-muted" },
};

export function CheckList({ label, items, className }: CheckListProps) {
  return (
    <ul aria-label={label} data-slot="check-list" className={cn("flex min-w-0 flex-col rounded-md elev-sunk py-1", className)}>
      {items.map((item) => {
        const { icon: IconComponent, color } = ICON[item.status];
        const action = item.action;
        return (
          <li
            key={item.id}
            data-slot="check-list-item"
            data-status={item.status}
            data-testid={item.testId}
            className="flex min-w-0 flex-col gap-2 border-b border-border-1 px-4 py-3 last:border-b-0"
          >
            <div className="flex min-w-0 items-start gap-3">
              <IconComponent size={20} aria-hidden="true" className={cn("shrink-0", color)} />
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <p className="type-body text-text-primary">{item.sentence}</p>
                {item.meta ? <p className="type-caption text-text-secondary tabular-nums">{item.meta}</p> : null}
              </div>
              <Tag status={item.status}>{item.word}</Tag>
              {action ? (
                <Button
                  size="dense"
                  icon={action.icon}
                  onClick={action.onClick}
                  loading={action.loading ?? false}
                  data-testid={action.testId}
                  disabled={Boolean(action.disabledReason)}
                  disabledReason={action.disabledReason ?? ""}
                >
                  {action.label}
                </Button>
              ) : null}
            </div>
            {item.fix ? <div className="flex min-w-0 flex-col gap-2 pl-8">{item.fix}</div> : null}
          </li>
        );
      })}
    </ul>
  );
}
