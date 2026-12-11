import { ArrowRightIcon } from "@phosphor-icons/react";
import { readinessCopy, subjectOfIssue } from "../copy/readiness.ts";
import type { StudioValidationIssue } from "../types.ts";
import { Button } from "../ui/button.tsx";
import { Sheet } from "../ui/sheet.tsx";
import { StatusDot } from "../ui/tag.tsx";
import { issuesDrawerFacts } from "./issues-drawer-facts.tsx";
import type { CheckState } from "./issues-drawer-facts.tsx";

// Story 13.1 (audit P1-3): the project's issues, opened from the environment chip, on the shared sheet. It replaces the
// inline issues strip of the legacy shell. Each issue is its plain sentence and fix (AD-10), with a button that goes to
// the field it names; the code and the raw message wait under Details. What the sheet may claim comes from
// issues-drawer-facts (story 11.21): a check that has not run is never reported as clean.

export interface IssuesSheetProps {
  open: boolean;
  onClose: () => void;
  project: CheckState;
  secrets: CheckState;
  issues: StudioValidationIssue[];
  revision: number;
  projectState: Parameters<typeof subjectOfIssue>[1];
  onJump: (issue: StudioValidationIssue) => void;
}

export function IssuesSheet({ open, onClose, project, secrets, issues, revision, projectState, onJump }: IssuesSheetProps) {
  const facts = issuesDrawerFacts({ project, secrets, issueCount: issues.length, revision });
  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={facts.title}
      footer={
        <Button data-testid="close-issues-drawer" onClick={onClose}>
          Close
        </Button>
      }
    >
      <div data-testid="studio-issues-drawer" className="flex min-w-0 flex-col gap-3">
        <span data-testid="issues-drawer-title" className="sr-only">
          {facts.title}
        </span>
        {facts.status ? (
          <p data-testid="issues-drawer-status" className="type-body text-text-secondary">
            {facts.status}
          </p>
        ) : null}
        {facts.listIssues && issues.length > 0 ? (
          <ul className="flex min-w-0 flex-col rounded-md elev-sunk">
            {issues.map((issue, idx) => {
              const copy = readinessCopy(issue.code, subjectOfIssue(issue, projectState));
              return (
                <li key={issue.id} className="flex min-w-0 flex-col gap-2 border-b border-border-1 px-3 py-3 last:border-b-0">
                  <div className="flex min-w-0 items-start justify-between gap-3">
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <span className="flex min-w-0 items-center gap-2 type-body text-text-primary">
                        <StatusDot status={issue.severity === "error" ? "danger" : "warn"} />
                        <span className="min-w-0 break-words">{copy.sentence}</span>
                      </span>
                      {copy.fix ? <span className="type-caption text-text-secondary">{copy.fix}</span> : null}
                    </div>
                    <Button
                      size="dense"
                      icon={ArrowRightIcon}
                      data-testid={`issue-jump-item-${idx}`}
                      data-issue-target={issue.nodeId ?? issue.brickId ?? issue.entityName ?? issue.id}
                      onClick={() => {
                        onClose();
                        onJump(issue);
                      }}
                    >
                      Go to it
                    </Button>
                  </div>
                  <details data-testid={`issue-details-${idx}`} className="type-caption text-text-muted">
                    <summary className="cursor-pointer">Details</summary>
                    <code className="type-mono break-all">
                      {issue.code}: {issue.message}
                      {issue.suggestedFix ? ` ${issue.suggestedFix}` : ""}
                    </code>
                  </details>
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>
    </Sheet>
  );
}
