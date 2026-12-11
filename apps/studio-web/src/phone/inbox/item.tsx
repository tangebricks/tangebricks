import { ArrowLeftIcon } from "@phosphor-icons/react";
import { useParams, useSearch } from "@tanstack/react-router";
import { useMemo } from "react";
import {
  EXPIRED_REASON,
  ITEM_FAILED,
  PLAN_NOT_RECORDED,
  SQL_NOT_STORED,
  approvalSentence,
  approvalTitle,
  envLabel,
  expiryLabel,
} from "../../copy/approvals.ts";
import { NO_CHANGES, changeCount } from "../../copy/changes.ts";
import { describeError } from "../../copy/errors.ts";
import { PHONE_INBOX_COPY } from "../../copy/phone.ts";
import { effectiveStatus } from "../../data/approvals.ts";
import { approvalOutcome, approvalRevision, approvalRiskTag, boundPlanOf, requesterName } from "../../pages/inbox/approvals.ts";
import { changeRows } from "../../pages/inbox/changes.ts";
import { relativeAge } from "../../copy/time.ts";
import { outcome, proposalTitle, proposerName, riskTag } from "../../pages/inbox/items.ts";
import type { InboxShow } from "../../pages/inbox/items.ts";
import { useStudioStore } from "../../store.ts";
import type { ProposalRecord } from "../../types.ts";
import { BoundPlan } from "../../ui/bound-plan.tsx";
import { Callout } from "../../ui/callout.tsx";
import { ErrorState } from "../../ui/error-state.tsx";
import { Link } from "../../ui/link.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { Tag } from "../../ui/tag.tsx";
import { ApprovalDecision, SuggestionDecision } from "./decide.tsx";
import { PlainChanges } from "./plain-changes.tsx";
import { phoneEntry, usePhoneInbox } from "./use-phone-inbox.ts";
import type { PhoneApproval } from "./use-phone-inbox.ts";

// Story 12.4 (EXPERIENCE.md Responsive & Platform, the phone Inbox): `/p/$project/inbox/$itemId` at phone width, the
// item as its own screen under a link back to the list. A suggested change: who and when, its title, the plain summary
// the server wrote (AD-9) and the agent's words, the risk reasons, and its changes as plain rows. An approval request:
// who and when, the one-line action, the risk reasons, the expiry, and the plan it is bound to (ui/bound-plan.tsx,
// built from what the request stored). Story 12.5 adds the decision bar under it (decide.tsx): accept or approve and
// reject, a risky item reject-only. States: loading, the listing's error with Retry, an item that no longer exists, an
// approval that could not load, and an expired request.

/** The search of the Inbox routes (`show=done`), carried back to the list. */
function useShow(): InboxShow {
  const search = useSearch({ strict: false }) as { show?: unknown };
  return search.show === "done" ? "done" : "pending";
}

function BackLink({ project }: { project: string }) {
  return (
    <Link
      to="/p/$project/inbox"
      params={{ project }}
      search={(prev) => prev}
      data-testid="phone-inbox-back"
      className="inline-flex min-h-control-height w-fit items-center gap-2 type-label"
    >
      <ArrowLeftIcon size={16} aria-hidden="true" />
      {PHONE_INBOX_COPY.back}
    </Link>
  );
}

export function PhoneInboxItem({ project }: { project: string }) {
  const { itemId = "" } = useParams({ strict: false }) as { itemId?: string };
  const show = useShow();
  const userId = useStudioStore((s) => s.user?.id ?? null);
  const inbox = usePhoneInbox(project, show, itemId);
  const entry = phoneEntry(inbox, itemId);

  let body;
  if (inbox.proposalsError) {
    const failure = describeError(inbox.proposalsError);
    body = (
      <div data-testid="phone-inbox-error">
        <ErrorState sentence={failure.text} details={failure.details ?? undefined} onRetry={inbox.retryProposals} retrying={inbox.retryingProposals} />
      </div>
    );
  } else if (entry?.kind === "approval") {
    body = <ApprovalScreen project={project} approval={entry.approval} now={inbox.now} />;
  } else if (entry) {
    body = <SuggestionScreen project={project} proposal={entry.proposal} userId={userId} now={inbox.now} />;
  } else if (!inbox.loaded) {
    body = (
      <Loading label={PHONE_INBOX_COPY.loadingItem}>
        <Skeleton shape="title" className="w-3/4" />
        <Skeleton shape="text" className="w-full" />
        <Skeleton shape="row-two-line" className="w-full" />
      </Loading>
    );
  } else if (inbox.approvalsError) {
    body = (
      <div data-testid="phone-inbox-item-failed">
        <Callout
          variant="danger"
          title={ITEM_FAILED}
          details={describeError(inbox.approvalsError).details ?? undefined}
          action={{ label: inbox.retryingApprovals ? "Retrying" : "Retry", onClick: inbox.retryApprovals }}
        >
          The approval requests could not be listed, so Studio cannot show it yet.
        </Callout>
      </div>
    );
  } else {
    body = (
      <div data-testid="phone-inbox-missing">
        <Callout variant="info" title={PHONE_INBOX_COPY.missingTitle}>
          {PHONE_INBOX_COPY.missingBody}
        </Callout>
      </div>
    );
  }

  return (
    <div data-testid="phone-inbox-item" data-item-id={itemId} data-kind={entry?.kind ?? ""} className="flex min-w-0 flex-col gap-4 px-4 py-3">
      <BackLink project={project} />
      {body}
    </div>
  );
}

function RiskReasons({ reasons }: { reasons: readonly string[] }) {
  return (
    <div data-testid="phone-inbox-risk">
      <Callout variant="warn" title={PHONE_INBOX_COPY.riskTitle}>
        <ul className="flex list-disc flex-col gap-1 pl-5">
          {reasons.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      </Callout>
    </div>
  );
}

function Byline({ who, kind, createdAt, now }: { who: string; kind: string; createdAt: string; now: number }) {
  return (
    <p className="type-caption break-words text-text-secondary">
      {`${who} · ${kind} · `}
      <time dateTime={createdAt} className="tabular-nums">
        {relativeAge(createdAt, now)}
      </time>
    </p>
  );
}

function SuggestionScreen({ project, proposal, userId, now }: { project: string; proposal: ProposalRecord; userId: string | null; now: number }) {
  const baseState = useStudioStore((s) => (s.projectState?.project === project ? s.projectState : null));
  const rows = useMemo(() => changeRows(proposal, baseState), [proposal, baseState]);
  const title = proposalTitle(proposal);
  const plain = proposal.plainSummary?.trim() ?? "";
  const note = proposal.summary?.trim() ?? "";
  const risk = riskTag(proposal);
  const done = outcome(proposal);
  const reasons = proposal.risk?.level === "risky" ? proposal.risk.reasons : [];
  return (
    <article aria-labelledby="phone-inbox-item-title" data-testid="phone-inbox-suggestion" className="flex min-w-0 flex-col gap-4">
      <header className="flex min-w-0 flex-col gap-2">
        <Byline who={proposerName(proposal, userId)} kind={PHONE_INBOX_COPY.suggestion} createdAt={proposal.createdAt} now={now} />
        <h1 id="phone-inbox-item-title" data-testid="phone-inbox-item-title" className="type-h2 break-words text-text-primary">
          {title}
        </h1>
        {plain ? (
          <p data-testid="phone-inbox-plain-summary" className="type-body break-words text-text-primary">
            {plain}
          </p>
        ) : null}
        {note && note !== title ? <p className="type-body break-words whitespace-pre-line text-text-secondary">{note}</p> : null}
        <span className="flex min-w-0 flex-wrap gap-1">
          {done ? <Tag status={done.status}>{done.word}</Tag> : null}
          {risk ? <Tag status={risk.status}>{risk.word}</Tag> : null}
          <Tag status="neutral">{changeCount(rows.length)}</Tag>
        </span>
      </header>
      {reasons.length > 0 ? <RiskReasons reasons={reasons} /> : null}
      <section aria-labelledby="phone-inbox-changes" className="flex min-w-0 flex-col gap-2">
        <h2 id="phone-inbox-changes" className="type-label text-text-primary">
          {PHONE_INBOX_COPY.changesTitle}
        </h2>
        <div data-testid="phone-inbox-changes" className="min-w-0">
          {rows.length === 0 ? <p className="rounded-md elev-sunk px-4 py-6 type-body text-text-secondary">{NO_CHANGES}</p> : <PlainChanges changes={rows} />}
        </div>
      </section>
      <SuggestionDecision project={project} proposal={proposal} changes={rows.length} />
    </article>
  );
}

function ApprovalScreen({ project, approval, now }: { project: string; approval: PhoneApproval; now: number }) {
  const status = effectiveStatus(approval, now);
  const agent = requesterName(approval);
  const title = approvalTitle(approval.action, approval.env, approval.target);
  const risk = approvalRiskTag(approval);
  const done = approvalOutcome(approval, now);
  const plan = useMemo(() => boundPlanOf(approval), [approval]);
  const reasons = approval.risk?.level === "risky" ? approval.risk.reasons : [];
  return (
    <article aria-labelledby="phone-inbox-item-title" data-testid="phone-inbox-approval" data-status={status} className="flex min-w-0 flex-col gap-4">
      <header className="flex min-w-0 flex-col gap-2">
        <Byline who={agent} kind={PHONE_INBOX_COPY.approval} createdAt={approval.createdAt} now={now} />
        <h1 id="phone-inbox-item-title" data-testid="phone-inbox-item-title" className="type-h2 break-words text-text-primary">
          {title}
        </h1>
        <p data-testid="phone-inbox-approval-sentence" className="type-body break-words text-text-primary">
          {approvalSentence(agent, approval.action, approval.env, approval.target, approvalRevision(approval))}
        </p>
        <span className="flex min-w-0 flex-wrap gap-1">
          {done ? <Tag status={done.status}>{done.word}</Tag> : <Tag status="neutral">{expiryLabel(approval.expiresAt, now)}</Tag>}
          {risk ? <Tag status={risk.status}>{risk.word}</Tag> : null}
          <Tag status="neutral">{envLabel(approval.env)}</Tag>
        </span>
      </header>
      {status === "expired" ? (
        <div data-testid="phone-inbox-expired">
          <Callout variant="info" title={EXPIRED_REASON} />
        </div>
      ) : null}
      {reasons.length > 0 ? <RiskReasons reasons={reasons} /> : null}
      <div data-testid="phone-inbox-bound-plan" className="min-w-0">
        <BoundPlan label="The plan this request is bound to" notRecorded={PLAN_NOT_RECORDED} sqlNotStored={SQL_NOT_STORED} headingLevel={3} {...plan} />
      </div>
      <ApprovalDecision project={project} approval={approval} now={now} />
    </article>
  );
}
