import { RobotIcon } from "@phosphor-icons/react";
import type { Icon } from "@phosphor-icons/react";
import { useId } from "react";
import { Button } from "./button.tsx";
import { cn } from "./lib/utils.ts";
import { Switch } from "./switch.tsx";
import { Tag } from "./tag.tsx";
import type { Status } from "./tag.tsx";
import { TruncatedText } from "./truncated-text.tsx";

// Agent card (story 11.13; DESIGN.md Icon tile, status-info; EXPERIENCE.md Agents): one connected agent. Its tile (an
// agent's face is status-info), its name and state, the facts that place it (the project, the member it acts for, last
// seen), and its scopes as plain switches that apply through a confirm the page owns. One action (Revoke) sits at the
// top right. A switch that can't change says why under it; a card shown read only has no switches, only the scopes it
// holds, as words.

interface AgentCardScope {
  id: string;
  label: string;
  description: string;
  checked: boolean;
  /** Why this switch can't change now; the switch is disabled and the reason shows under it. */
  disabledReason?: string | null;
  onCheckedChange: (checked: boolean) => void;
}

export interface AgentCardProps {
  name: string;
  status: { status: Status; word: string };
  /** Short facts in order: the project, who it acts for, last seen. */
  facts: string[];
  /** The scopes group's name, for screen readers ("What Claude Code may do"). */
  scopesLabel: string;
  /** The switches; null shows the scopes it holds as words, with nothing to change (revoked, or a read-only viewer). */
  scopes: AgentCardScope[] | null;
  /** The scopes it holds, as words, when `scopes` is null. */
  heldScopes?: string[];
  action?: { label: string; icon?: Icon; onClick: () => void; disabledReason?: string | null; testId?: string } | null;
  testId?: string;
  /** Layout classes only. */
  className?: string;
}

export function AgentCard({ name, status, facts, scopesLabel, scopes, heldScopes = [], action, testId, className }: AgentCardProps) {
  const titleId = useId();
  const scopesId = useId();
  return (
    <article
      data-slot="agent-card"
      data-testid={testId}
      aria-labelledby={titleId}
      className={cn("flex min-w-0 flex-col gap-4 rounded-md p-4 elev-1", className)}
    >
      <div className="flex min-w-0 items-start gap-3">
        <span aria-hidden="true" className="flex size-control-height shrink-0 items-center justify-center rounded elev-sunk text-status-info">
          <RobotIcon size={18} />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex min-w-0 items-center gap-2">
            <h3 id={titleId} className="min-w-0 type-label text-text-primary">
              <TruncatedText>{name}</TruncatedText>
            </h3>
            <Tag status={status.status}>{status.word}</Tag>
          </div>
          <ul className="flex min-w-0 flex-wrap gap-x-3 gap-y-1 type-caption text-text-secondary">
            {facts.map((fact) => (
              <li key={fact} className="min-w-0">
                {fact}
              </li>
            ))}
          </ul>
        </div>
        {action ? (
          <Button
            variant="secondary"
            size="dense"
            icon={action.icon}
            onClick={action.onClick}
            data-testid={action.testId}
            reasonPlacement="tooltip"
            disabled={Boolean(action.disabledReason)}
            disabledReason={action.disabledReason ?? ""}
          >
            {action.label}
          </Button>
        ) : null}
      </div>
      <div role="group" aria-labelledby={scopesId} className="flex min-w-0 flex-col gap-2 rounded-md p-3 elev-sunk">
        <p id={scopesId} className="type-caption text-text-secondary">
          {scopesLabel}
        </p>
        {scopes ? (
          <div className="grid min-w-0 grid-cols-1 gap-3 md:grid-cols-2">
            {scopes.map((scope) => (
              <Switch
                key={scope.id}
                label={scope.label}
                description={scope.description}
                checked={scope.checked}
                onCheckedChange={scope.onCheckedChange}
                {...(scope.disabledReason ? { disabledReason: scope.disabledReason } : {})}
              />
            ))}
          </div>
        ) : (
          <ul className="flex min-w-0 flex-wrap gap-2">
            {heldScopes.map((word) => (
              <li key={word}>
                <Tag status="neutral">{word}</Tag>
              </li>
            ))}
          </ul>
        )}
      </div>
    </article>
  );
}
