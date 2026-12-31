import { CheckIcon, XIcon } from "@phosphor-icons/react";
import { useRouter } from "@tanstack/react-router";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { ApprovalRequestRecord } from "../../api.ts";
import {
  AFTER_APPROVING,
  APPROVAL_OUTCOME_SENTENCE,
  CODE_REVIEW_LINK,
  CODE_REVIEW_NO_LINK,
  EXPIRED_REASON,
  PLAN_NOT_RECORDED,
  SQL_NOT_STORED,
  approvalSentence,
  approvalTitle,
  envLabel,
  expiryLabel,
} from "../../copy/approvals.ts";
import { errorCopy } from "../../copy/errors.ts";
import { effectiveStatus, useDecideApproval, useDecidingApprovals } from "../../data/approvals.ts";
import type { ApprovalDecisionResult } from "../../data/approvals.ts";
import { useCan } from "../../data/permissions.ts";
import { ActionBar } from "../../ui/action-bar.tsx";
import { BoundPlan } from "../../ui/bound-plan.tsx";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { Link } from "../../ui/link.tsx";
import { Tag } from "../../ui/tag.tsx";
import {
  acknowledgedMajorLines,
  approvalOutcome,
  approvalRevision,
  approvalRiskTag,
  asksForCodeReview,
  boundPlanOf,
  codeReviewTarget,
  dataRestoreOf,
  fullHashesOf,
  requesterName,
  timedJobsOf,
} from "./approvals.ts";
import { absoluteTime, relativeAge } from "../../copy/time.ts";
import { TIMED_JOBS_COPY } from "../../copy/timed-jobs.ts";

// Story 8.5 (EXPERIENCE.md Inbox, approval-request detail; J3; component-specs 15; AD-7, AD-9, AD-10, AD-13): the
// selected approval request, top to bottom. Who asked and when; the action as a title, then one sentence; a sunk facts
// strip (environment, the server's risk, the expiry countdown or what happened, the revision); the server's risk
// reasons; what approving also does (acknowledged major upgrades, a data restore); the read-only plan the request is
// bound to (ui/bound-plan, from the stored summary only); and a floating bar with Reject and Approve, saying "Your agent
// runs it after you approve." Approve and Reject go through the approvals hook (src/data/approvals.ts): the server's
// answer goes into the cache and the decision's inbox frame is the only reload (story 8.3). Both ask
// `can("approve_requests")` (AD-13): a viewer sees them disabled with the helper's reason in the bar. A refusal shows
// the copy module's sentence with the code in a collapsed Details (AD-10), and the request stays. The countdown counts
// from `expiresAt` in whole minutes; when it reaches zero the request reads Expired and its actions are disabled with
// the reason, before the server's `expired` frame refetches. When the request leaves pending, a polite live region says what happened and
// focus moves to the heading if it would otherwise drop to the page.

/**
 * Review fix 1: where the public page files a request covers can be read before approving. A deploy's files are those
 * of the revision it deploys, so History opens that revision compared with the one live now; other requests hold no
 * revision to open, so the callout says where the text is not.
 */
function CodeReviewCallout({ project, approval }: { project: string; approval: ApprovalRequestRecord }) {
  const router = useRouter({ warn: false }) as ReturnType<typeof useRouter> | null;
  const target = codeReviewTarget(approval);
  return (
    <div data-testid="approval-code-review">
      <Callout variant="warn" title="Public page files change.">
        <p>Read their code before you approve.</p>
        {target && router ? (
          <p>
            <Link
              data-testid="approval-code-review-link"
              to="/p/$project/history/$revision"
              params={{ project, revision: String(target.revision) }}
              search={target.compare !== null ? { compare: target.compare } : {}}
            >
              {CODE_REVIEW_LINK}
            </Link>
          </p>
        ) : (
          <p data-testid="approval-code-review-missing">{CODE_REVIEW_NO_LINK}</p>
        )}
      </Callout>
    </div>
  );
}

export interface ApprovalDetailProps {
  project: string;
  approval: ApprovalRequestRecord;
  /** The page's clock (ms), ticking at least each minute and at the soonest expiry. */
  now: number;
}

/** What a refused or failed decision says: the copy module's sentence and fix; the code (and message) only in Details. */
function decisionRefusal(result: ApprovalDecisionResult | undefined, error: unknown): { sentence: string; details: string | null } | null {
  if (result && !result.ok) {
    const copy = errorCopy(result.code);
    return {
      sentence: copy.fix ? `${copy.sentence} ${copy.fix}` : copy.sentence,
      details: result.message && result.message !== result.code ? `${result.code}: ${result.message}` : result.code,
    };
  }
  if (error) {
    const copy = errorCopy("APPROVAL_DECISION_FAILED");
    return { sentence: copy.fix ? `${copy.sentence} ${copy.fix}` : copy.sentence, details: error instanceof Error ? error.message : null };
  }
  return null;
}

/** Rendered with `key={approvalId}`, so a refusal shown for one request never shows on the next. */
export function ApprovalDetail({ project, approval, now }: ApprovalDetailProps) {
  const headingId = useId();
  const statusId = useId();
  const gate = useCan("approve_requests");
  const decide = useDecideApproval(project);
  const deciding = useDecidingApprovals(project);
  const savingDecision = decide.isPending ? (decide.variables?.decision ?? null) : null;
  const busy = deciding.includes(approval.approvalId);

  const status = effectiveStatus(approval, now);
  const pending = status === "pending";
  const done = approvalOutcome(approval, now);
  const agent = requesterName(approval);
  const title = approvalTitle(approval.action, approval.env, approval.target);
  const risk = approvalRiskTag(approval);
  const plan = useMemo(() => boundPlanOf(approval), [approval]);
  const hashes = useMemo(() => fullHashesOf(approval), [approval]);
  const majors = useMemo(() => acknowledgedMajorLines(approval), [approval]);
  const restore = dataRestoreOf(approval, now);
  const timedJobs = timedJobsOf(approval);
  const revision = approvalRevision(approval);
  const refusal = decisionRefusal(decide.data, decide.error);

  const expired = status === "expired";
  const disabledReason = expired ? EXPIRED_REASON : (gate.reason ?? (busy ? "Studio is still saving your decision." : ""));
  const barStatus = expired ? EXPIRED_REASON : (gate.reason ?? (busy ? "Saving your decision." : AFTER_APPROVING));
  const blocked = expired || !gate.allowed || busy;

  const headingRef = useRef<HTMLHeadingElement>(null);
  const [announcement, setAnnouncement] = useState("");
  const wasPending = useRef(pending);
  useEffect(() => {
    if (wasPending.current && status !== "pending") {
      setAnnouncement(APPROVAL_OUTCOME_SENTENCE[status]);
      // The actions just unmounted: focus would drop to the page, so it goes to the heading. Focus elsewhere stays.
      const active = document.activeElement;
      if (!active || active === document.body) headingRef.current?.focus();
    }
    wasPending.current = pending;
  }, [pending, status]);

  const send = (decision: "approve" | "reject") => {
    decide.reset();
    decide.mutate({ approvalId: approval.approvalId, decision });
  };

  return (
    <article
      aria-labelledby={headingId}
      data-testid="approval-detail"
      data-approval-id={approval.approvalId}
      data-status={status}
      className="flex min-w-0 flex-col gap-5 rounded-md elev-1 p-5"
    >
      <header className="flex min-w-0 flex-col gap-2">
        <p className="type-caption text-text-secondary">
          <span data-testid="approval-detail-agent">{agent}</span>
          {" · Approval request · "}
          <time dateTime={approval.createdAt} title={absoluteTime(approval.createdAt)} className="tabular-nums">
            {relativeAge(approval.createdAt, now)}
          </time>
        </p>
        <h2
          ref={headingRef}
          id={headingId}
          tabIndex={-1}
          data-testid="approval-detail-title"
          className="rounded-xs type-h2 text-text-primary outline-hidden focus-visible:focus-ring"
        >
          {title}
        </h2>
        <p data-testid="approval-detail-sentence" className="type-body text-text-primary">
          {approvalSentence(agent, approval.action, approval.env, approval.target, revision)}
        </p>
        {done ? (
          <p data-testid="approval-detail-outcome" className="flex items-center gap-2 type-body text-text-secondary">
            <Tag status={done.status}>{done.word}</Tag>
          </p>
        ) : null}
      </header>

      <dl data-testid="approval-detail-facts" className="grid min-w-0 grid-cols-2 gap-x-6 gap-y-3 rounded-md elev-sunk px-4 py-3 type-body">
        <div className="flex min-w-0 flex-col gap-1">
          <dt className="type-caption text-text-secondary">Environment</dt>
          <dd data-testid="approval-fact-env" className="text-text-primary">
            {envLabel(approval.env)}
          </dd>
        </div>
        <div className="flex min-w-0 flex-col items-start gap-1">
          <dt className="type-caption text-text-secondary">Risk</dt>
          <dd data-testid="approval-fact-risk" data-level={approval.risk?.level ?? ""} className="flex min-w-0 items-start text-text-primary">
            {risk ? <Tag status={risk.status}>{risk.word}</Tag> : <span className="text-text-secondary">Not checked</span>}
          </dd>
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <dt className="type-caption text-text-secondary">{pending ? "Expires" : "Result"}</dt>
          <dd data-testid="approval-fact-expiry" className="text-text-primary tabular-nums">
            {pending ? expiryLabel(approval.expiresAt, now) : (done?.word ?? "")}
          </dd>
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <dt className="type-caption text-text-secondary">After approving</dt>
          <dd className="text-text-primary">{AFTER_APPROVING}</dd>
        </div>
      </dl>

      {approval.risk?.level === "risky" && approval.risk.reasons.length > 0 ? (
        <div data-testid="approval-detail-risk">
          <Callout variant="warn" title="Review this one with care.">
            <ul className="flex list-disc flex-col gap-1 pl-5">
              {approval.risk.reasons.map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
          </Callout>
        </div>
      ) : null}

      {majors.length > 0 ? (
        <div data-testid="approval-acknowledged-majors">
          <Callout variant="warn" title="Approving also acknowledges these major brick upgrades.">
            <ul className="flex list-disc flex-col gap-1 pl-5 type-mono">
              {majors.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </Callout>
        </div>
      ) : null}

      {timedJobs.length > 0 ? (
        <div role="group" aria-label={TIMED_JOBS_COPY.approval} data-testid="approval-timed-jobs">
          <Callout variant="warn" title={TIMED_JOBS_COPY.approval}>
            <ul className="flex list-disc flex-col gap-1 pl-5">
              {timedJobs.map((job) => (
                <li key={job.id}>{job.does}</li>
              ))}
            </ul>
          </Callout>
        </div>
      ) : null}

      {restore ? (
        <div role="group" aria-label="Approving also restores the data to a snapshot" data-testid="approval-data-restore">
          <Callout variant="warn" title="Approving also restores the data to a snapshot.">
            <p>{restore.sentence}</p>
            {restore.retentionWarning ? <p data-testid="approval-data-retention-warning">{restore.retentionWarning}</p> : null}
          </Callout>
        </div>
      ) : null}

      {asksForCodeReview(approval) ? <CodeReviewCallout project={project} approval={approval} /> : null}

      <div data-testid="approval-bound-plan" className="flex min-w-0 flex-col gap-2">
        <BoundPlan label="The plan this request is bound to" notRecorded={PLAN_NOT_RECORDED} sqlNotStored={SQL_NOT_STORED} {...plan} />
        {hashes.length > 0 ? (
          <details data-testid="approval-full-hashes" className="min-w-0 type-caption text-text-secondary">
            <summary className="w-fit cursor-pointer rounded-xs outline-hidden focus-visible:focus-ring">Full hashes</summary>
            <dl className="mt-2 flex min-w-0 flex-col gap-1">
              {hashes.map((hash) => (
                <div key={hash.label} className="flex min-w-0 flex-wrap gap-x-2">
                  <dt>{hash.label}</dt>
                  <dd className="min-w-0 type-mono break-all text-text-primary">{hash.value}</dd>
                </div>
              ))}
            </dl>
          </details>
        ) : null}
      </div>

      <p role="status" data-testid="approval-detail-announcement" className="sr-only">
        {announcement}
      </p>

      {refusal ? (
        <div role="alert" data-testid="approval-detail-error">
          <Callout variant="danger" title={refusal.sentence} details={refusal.details ?? undefined} />
        </div>
      ) : null}

      {pending || expired ? (
        <ActionBar label="Decide on this approval request" status={barStatus} statusId={statusId}>
          <Button
            data-testid="approval-reject"
            icon={XIcon}
            loading={savingDecision === "reject"}
            disabled={blocked}
            disabledReason={disabledReason}
            reasonPlacement="tooltip"
            aria-describedby={statusId}
            onClick={() => send("reject")}
          >
            Reject
          </Button>
          <Button
            data-testid="approval-approve"
            variant="primary"
            icon={CheckIcon}
            loading={savingDecision === "approve"}
            disabled={blocked}
            disabledReason={disabledReason}
            reasonPlacement="tooltip"
            aria-describedby={statusId}
            onClick={() => send("approve")}
          >
            Approve
          </Button>
        </ActionBar>
      ) : null}
    </article>
  );
}
