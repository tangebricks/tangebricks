import { CheckIcon, XIcon } from "@phosphor-icons/react";
import { useId } from "react";
import type { ReactNode } from "react";
import { staleSuggestion } from "../../copy/changes.ts";
import { describeError, errorText } from "../../copy/errors.ts";
import { PHONE_INBOX_COPY } from "../../copy/phone.ts";
import { effectiveStatus, useDecideApproval, useDecidingApprovals } from "../../data/approvals.ts";
import { useCan } from "../../data/permissions.ts";
import { useAcceptProposal, useRejectProposal, useReviewSaving } from "../../data/proposals.ts";
import { approvalOutcome } from "../../pages/inbox/approvals.ts";
import { isPending, outcome } from "../../pages/inbox/items.ts";
import type { ProposalRecord } from "../../types.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { usePageLink } from "../open-on-desktop.tsx";
import { usePhoneProject } from "../project-state.ts";
import type { PhoneApproval } from "./use-phone-inbox.ts";

// Story 12.5 (EXPERIENCE.md Responsive & Platform, J3; AD-9, AD-12, AD-13): the decision bar of the phone Inbox item
// screen. A non-risky suggested change shows Reject and "Accept n changes" (the whole suggestion: choosing only some of
// its changes stays on a computer); a non-risky approval request shows Reject and Approve. A risky item (the server's
// risk; the phone never works it out) shows only Reject, and "Review on desktop" with why and the item's link to copy.
// The phone UI marks its accepts and approves (api.ts), and studio-api refuses a marked one on a risky item
// (RISKY_NEEDS_DESKTOP), so a bug in this bar can't accept one. That guards the phone UI, not the person: they may approve
// on a computer. The buttons follow can('review_proposals') and can('approve_requests'): a viewer gets none, only what their
// role can't do. A refusal shows the copy module's sentence, its code under Details (AD-10). After a decision made here,
// a polite status line says what happened. The buttons are the only controls the phone route guard allows
// (`data-phone-action` accept and reject).
// Story 13.5 (audit P1-14 to P1-16): Reject and Accept sit 16px apart; while a decision saves, why the buttons are
// disabled is a line of text under them (a phone has no hover, so a tooltip is never seen); and when the app changed
// since the agent based its suggestion on it, the bar warns above Accept, as the desktop Inbox does.

const ACCEPT = { "data-phone-action": "accept" } as const;
const REJECT = { "data-phone-action": "reject" } as const;

/** A viewer reads the item and what their role can't do (story 12.4's note). */
function ViewerNote({ reason }: { reason: string | null | undefined }) {
  return (
    <p data-testid="phone-inbox-decide-note" className="type-caption text-text-secondary">
      {`${PHONE_INBOX_COPY.viewerTitle} ${reason ?? ""}`.trim()}
    </p>
  );
}

/** Why a risky item is reject-only here, and its link to open on a computer. */
function ReviewOnDesktop() {
  const link = usePageLink();
  const id = useId();
  return (
    <section aria-labelledby={id} data-testid="phone-inbox-review-on-desktop" className="flex min-w-0 flex-col gap-2">
      <h2 id={id} className="type-label text-text-primary">
        {PHONE_INBOX_COPY.reviewOnDesktopTitle}
      </h2>
      <p className="type-body text-text-secondary">{PHONE_INBOX_COPY.riskyOnlyReject}</p>
      <p className="type-caption text-text-secondary">{PHONE_INBOX_COPY.itemLinkLabel}</p>
      <p data-testid="phone-inbox-item-link" className="min-w-0 rounded elev-sunk px-3 py-2 type-mono break-all text-text-primary select-all">
        {link}
      </p>
    </section>
  );
}

function Refusal({ text, details }: { text: string; details: string | null }) {
  return (
    <div data-testid="phone-inbox-decide-error">
      <Callout variant="danger" title={text} details={details ?? undefined} />
    </div>
  );
}

interface BarProps {
  risky: boolean;
  refusal: { text: string; details: string | null } | null;
  /** The suggestion is based on an older revision than the app's. */
  stale?: { title: string; body: string } | null;
  /** Why the buttons are disabled, shown as text under them; `id` is what the buttons are described by. */
  reason: { id: string; text: string } | null;
  children: ReactNode;
}

/** The buttons' shared disabled reason: its id while they are busy, so each is described by the visible line. */
function useBusyReason(busy: boolean): { reason: BarProps["reason"]; describedBy: string | undefined } {
  const id = useId();
  return busy ? { reason: { id, text: PHONE_INBOX_COPY.saving }, describedBy: id } : { reason: null, describedBy: undefined };
}

/**
 * The bar: the region, a refusal above the buttons, the out-of-date warning, Review on desktop for a risky item, the
 * buttons, then why they are disabled.
 */
function Bar({ risky, refusal, stale, reason, children }: BarProps) {
  const id = useId();
  return (
    <section aria-labelledby={id} data-testid="phone-inbox-decide" data-risky={risky ? "" : undefined} className="flex min-w-0 flex-col gap-3">
      <h2 id={id} className="sr-only">
        {PHONE_INBOX_COPY.decideLabel}
      </h2>
      {refusal ? <Refusal {...refusal} /> : null}
      {stale ? (
        <div data-testid="phone-inbox-stale">
          <Callout variant="warn" title={stale.title}>
            {stale.body}
          </Callout>
        </div>
      ) : null}
      {risky ? <ReviewOnDesktop /> : null}
      <div data-testid="phone-inbox-decide-buttons" className="flex min-w-0 flex-wrap items-center gap-4">
        {children}
      </div>
      {reason ? (
        <p id={reason.id} data-testid="phone-inbox-decide-reason" className="type-caption text-text-secondary">
          {reason.text}
        </p>
      ) : null}
    </section>
  );
}

/** Said once a decision made in this tab has landed; the region is there before, so it is announced. */
function Announcement({ text }: { text: string }) {
  return (
    <p role="status" data-testid="phone-inbox-decided" className="sr-only">
      {text}
    </p>
  );
}

export function SuggestionDecision({ project, proposal, changes }: { project: string; proposal: ProposalRecord; changes: number }) {
  const gate = useCan("review_proposals");
  const accept = useAcceptProposal(project, proposal.proposalId, { fromPhone: true });
  const reject = useRejectProposal(project, proposal.proposalId);
  const saving = useReviewSaving(project, proposal.proposalId);
  const pending = isPending(proposal);
  const done = outcome(proposal);
  const decidedHere = accept.isSuccess || reject.isSuccess;
  const { revision } = usePhoneProject(project);
  const stale = pending && revision !== null && proposal.baseRev < revision ? staleSuggestion(proposal.baseRev, revision) : null;
  return (
    <>
      <Announcement text={decidedHere && done ? `${done.word}.` : ""} />
      {!pending ? null : gate.allowed ? (
        <SuggestionBar proposal={proposal} changes={changes} accept={accept} reject={reject} saving={saving} stale={stale} />
      ) : (
        <ViewerNote reason={gate.reason} />
      )}
    </>
  );
}

interface SuggestionBarProps {
  proposal: ProposalRecord;
  changes: number;
  accept: ReturnType<typeof useAcceptProposal>;
  reject: ReturnType<typeof useRejectProposal>;
  saving: ReturnType<typeof useReviewSaving>;
  stale: { title: string; body: string } | null;
}

function SuggestionBar({ proposal, changes, accept, reject, saving, stale }: SuggestionBarProps) {
  const risky = proposal.risk?.level === "risky";
  const failure = accept.error ?? reject.error;
  const described = failure ? describeError(failure) : null;
  const busy = saving !== null;
  const { reason, describedBy } = useBusyReason(busy);
  const send = (which: "accept" | "reject") => {
    accept.reset();
    reject.reset();
    (which === "accept" ? accept : reject).mutate();
  };
  return (
    <>
      <Bar risky={risky} refusal={described ? { text: described.text, details: described.details } : null} stale={stale} reason={reason}>
        <Button
          {...REJECT}
          data-testid="phone-inbox-reject"
          icon={XIcon}
          loading={saving === "reject"}
          disabled={busy}
          disabledReason={PHONE_INBOX_COPY.saving}
          reasonPlacement="tooltip"
          aria-describedby={describedBy}
          onClick={() => send("reject")}
        >
          {PHONE_INBOX_COPY.reject}
        </Button>
        {!risky && changes > 0 ? (
          <Button
            {...ACCEPT}
            data-testid="phone-inbox-accept"
            variant="primary"
            icon={CheckIcon}
            loading={saving === "accept"}
            disabled={busy}
            disabledReason={PHONE_INBOX_COPY.saving}
            reasonPlacement="tooltip"
            aria-describedby={describedBy}
            onClick={() => send("accept")}
          >
            {PHONE_INBOX_COPY.acceptAll(changes)}
          </Button>
        ) : null}
      </Bar>
      {!risky && changes > 1 ? <p className="type-caption text-text-secondary">{PHONE_INBOX_COPY.partialOnDesktop}</p> : null}
    </>
  );
}

export function ApprovalDecision({ project, approval, now }: { project: string; approval: PhoneApproval; now: number }) {
  const gate = useCan("approve_requests");
  const decide = useDecideApproval(project);
  const deciding = useDecidingApprovals(project);
  const status = effectiveStatus(approval, now);
  const done = approvalOutcome(approval, now);
  const decidedHere = decide.data?.ok === true && decide.variables?.approvalId === approval.approvalId;
  return (
    <>
      <Announcement text={decidedHere && done ? `${done.word}.` : ""} />
      {status !== "pending" ? null : gate.allowed ? (
        <ApprovalBar approval={approval} decide={decide} busy={deciding.includes(approval.approvalId)} />
      ) : (
        <ViewerNote reason={gate.reason} />
      )}
    </>
  );
}

function ApprovalBar({ approval, decide, busy }: { approval: PhoneApproval; decide: ReturnType<typeof useDecideApproval>; busy: boolean }) {
  const risky = approval.risk?.level === "risky";
  const saving = decide.isPending && decide.variables?.approvalId === approval.approvalId ? decide.variables.decision : null;
  const result = decide.variables?.approvalId === approval.approvalId ? decide.data : undefined;
  const refusal =
    result && !result.ok
      ? {
          text: errorText(result.code, { withDetails: true }),
          details: result.message && result.message !== result.code ? `${result.code}: ${result.message}` : result.code,
        }
      : decide.error && decide.variables?.approvalId === approval.approvalId
        ? { text: errorText("APPROVAL_DECISION_FAILED", { withDetails: true }), details: decide.error instanceof Error ? decide.error.message : null }
        : null;
  const { reason, describedBy } = useBusyReason(busy);
  const send = (decision: "approve" | "reject") => {
    decide.reset();
    decide.mutate({ approvalId: approval.approvalId, decision, fromPhone: true });
  };
  return (
    <Bar risky={risky} refusal={refusal} reason={reason}>
      <Button
        {...REJECT}
        data-testid="phone-inbox-reject"
        icon={XIcon}
        loading={saving === "reject"}
        disabled={busy}
        disabledReason={PHONE_INBOX_COPY.saving}
        reasonPlacement="tooltip"
        aria-describedby={describedBy}
        onClick={() => send("reject")}
      >
        {PHONE_INBOX_COPY.reject}
      </Button>
      {!risky ? (
        <Button
          {...ACCEPT}
          data-testid="phone-inbox-approve"
          variant="primary"
          icon={CheckIcon}
          loading={saving === "approve"}
          disabled={busy}
          disabledReason={PHONE_INBOX_COPY.saving}
          reasonPlacement="tooltip"
          aria-describedby={describedBy}
          onClick={() => send("approve")}
        >
          {PHONE_INBOX_COPY.approve}
        </Button>
      ) : null}
    </Bar>
  );
}
