import { WrenchIcon } from "@phosphor-icons/react";
import { MONITOR_LINKS_COPY } from "../../copy/monitor.ts";
import { readinessCopy, subjectOfIssue } from "../../copy/readiness.ts";
import type { NamedWorkflows } from "../../copy/readiness.ts";
import type { StudioValidationIssue } from "../../types.ts";
import { Callout } from "../../ui/callout.tsx";
import { Link } from "../../ui/link.tsx";
import { failedRunsSearch } from "../_shared/monitor-links.ts";
import type { CarriedSearch } from "../_shared/monitor-links.ts";
import type { FailingWorkflow } from "./state.ts";

// Story 8.8 (EXPERIENCE.md Overview, Needs attention; Fix-it pattern; AD-10): the project's readiness needs and
// validation issues as plain sentences, each with its fix and one Fix button that opens the object it is about. The code
// is kept only under the collapsed "Details" (an unknown code reads as the generic sentence). Hidden when there are none.
// A person whose role can't change the project sees the sentences without Fix, and why, once (AD-13).
// Story 11.9 (epic R8): the workflows failing in the environment in view (its health over the last 24 hours) are listed
// after the issues, each linking to its failed runs on Monitor's Runs tab, filtered (a read: every role sees it).

export interface NeedsAttentionProps {
  issues: readonly StudioValidationIssue[];
  /** The blueprint, for the names of workflows and steps the sentences use. */
  named: NamedWorkflows | null;
  /** Opens the object the issue is about; null when the role can't change the project. */
  onFix: ((issue: StudioValidationIssue) => void) | null;
  /** Whether an issue has a Fix: an unknown code has none (its sentence is generic, so no jump would be right). */
  canFix: (issue: StudioValidationIssue) => boolean;
  /** Why there is no Fix (the role helper's reason). */
  fixReason: string | null;
  /** Story 11.9: the workflows failing in the environment in view, and what their Monitor links carry. */
  failing?: { project: string; carried: CarriedSearch; workflows: readonly FailingWorkflow[] };
}

export function NeedsAttention({ issues, named, onFix, canFix, fixReason, failing }: NeedsAttentionProps) {
  const failingWorkflows = failing?.workflows ?? [];
  const count = issues.length + failingWorkflows.length;
  if (count === 0) return null;
  return (
    <section aria-labelledby="overview-attention-title" data-testid="overview-needs-attention" className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 items-baseline gap-3">
        <h2 id="overview-attention-title" className="type-h2 text-text-primary">
          Needs attention
        </h2>
        <span className="type-caption text-text-secondary tabular-nums">{count}</span>
      </div>
      {onFix === null && fixReason && issues.length > 0 ? (
        <p data-testid="overview-attention-readonly" className="type-body text-text-secondary">
          {fixReason}
        </p>
      ) : null}
      <ul className="flex min-w-0 flex-col gap-2">
        {issues.map((issue) => {
          const copy = readinessCopy(issue.code, subjectOfIssue(issue, named));
          return (
            <li key={issue.id} data-testid={`readiness-need-${issue.code}`} data-issue-id={issue.id} data-severity={issue.severity}>
              <Callout
                variant={issue.severity === "error" ? "warn" : "info"}
                title={copy.sentence}
                details={copy.code}
                {...(onFix && canFix(issue) ? { action: { label: "Fix", icon: WrenchIcon, onClick: () => onFix(issue) } } : {})}
              >
                {copy.fix}
              </Callout>
            </li>
          );
        })}
        {failing
          ? failingWorkflows.map((w) => (
              <li key={`failing:${w.workflowId}`} data-testid={`overview-failing-${w.workflowId}`} data-severity="warning">
                <Callout variant="warn" title={MONITOR_LINKS_COPY.failingTitle(w.name, w.failedCount)}>
                  <p>{MONITOR_LINKS_COPY.failingBody}</p>
                  <Link
                    to="/p/$project/monitor"
                    params={{ project: failing.project }}
                    search={failedRunsSearch(failing.carried, "24h", w.workflowId)}
                    aria-label={MONITOR_LINKS_COPY.failingLink(w.name)}
                    data-testid={`overview-failing-link-${w.workflowId}`}
                    className="mt-2 inline-block"
                  >
                    {MONITOR_LINKS_COPY.failingLinkText}
                  </Link>
                </Callout>
              </li>
            ))
          : null}
      </ul>
    </section>
  );
}
