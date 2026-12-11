import { CheckIcon, GraphIcon, XIcon } from "@phosphor-icons/react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { NO_CHANGES, changeCount, describeAcceptRefusal, staleSuggestion } from "../../copy/changes.ts";
import type { NamedWorkflows } from "../../copy/readiness.ts";
import { useCan } from "../../data/permissions.ts";
import {
  readChosenChanges,
  useAcceptProposal,
  useAcceptSelectedProposal,
  useRejectProposal,
  useReviewSaving,
  writeChosenChanges,
} from "../../data/proposals.ts";
import { useStudioStore } from "../../store.ts";
import type { ProposalRecord } from "../../types.ts";
import { ActionBar } from "../../ui/action-bar.tsx";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { DiffList } from "../../ui/diff-row.tsx";
import { Tag } from "../../ui/tag.tsx";
import { AssetsDiffSection } from "../../components/AssetsDiffSection.tsx";
import { IntegrationsDiffSection } from "../../components/IntegrationsDiffSection.tsx";
import { canvasWorkflowOf, changeRows, codeReviewOf, touchedObjects } from "./changes.ts";
import { absoluteTime, relativeAge } from "../../copy/time.ts";
import { isPending, outcome, proposalTitle, proposerName, riskTag } from "./items.ts";

// Stories 8.1 and 8.4 (EXPERIENCE.md Inbox, suggested-change detail; component-specs 15, 16; DESIGN.md floating action
// bar): the selected suggested change, top to bottom. Who suggested it and when; the title and the plain summary the
// server generated from the diff (AD-9), with the agent's own words under it; a sunk facts strip (how many changes,
// what they apply to, the revision they are based on, the risk the server gave, what accepting does); the "Nothing
// changes until you accept" callout; the changes as diff rows grouped by the object they touch, each with a checkbox;
// and "Show on canvas", which opens the canvas's existing proposal preview. A floating action bar offers Reject, Accept
// all and Accept the chosen changes, naming the revision the accept will create. Every action asks
// `can("review_proposals")` (AD-13): a viewer sees the checkboxes and the actions disabled, with the reason said once
// in the bar. A refusal from the server (a partial accept that would add a blocking need) shows the copy module's
// sentences and the code in a collapsed Details (AD-10); the item stays pending. Once the item is accepted or rejected
// the actions leave, so focus moves to the item's heading (when it would otherwise drop to the page) and a polite live
// region says what happened. The choice of changes is the review draft the canvas preview shares (Show on canvas and
// back keep it); the revision named comes from the store, which the project WebSocket's revision frames keep current,
// and an item based on an older revision says so. Coming back from the canvas focuses the item's heading.

/** What a screen reader hears when a suggested change is accepted or rejected while it is open. */
export function outcomeSentence(proposal: ProposalRecord): string {
  const done = outcome(proposal);
  if (!done) return "";
  const rev = typeof proposal.acceptedRev === "number" && proposal.status !== "rejected" ? ` Revision ${proposal.acceptedRev} created.` : "";
  return `${done.word}.${rev}`;
}

/** "Accept 2 changes as revision 14": the main action, naming the revision it creates when Studio knows it. */
export function acceptLabel(count: number, total: number, nextRevision: number | null): string {
  const what = count === total && total > 1 ? `Accept all ${total} changes` : `Accept ${changeCount(count)}`;
  return nextRevision !== null ? `${what} as revision ${nextRevision}` : what;
}

/** The objects as one line: "Invoice billing workflow, invoices data table". */
function objectsLine(objects: ReadonlyArray<{ type: string; name: string }>): string {
  return objects.map((o) => (o.name === o.type ? o.name : `${o.name} ${o.type.charAt(0).toLowerCase()}${o.type.slice(1)}`)).join(", ");
}

export interface InboxDetailProps {
  project: string;
  proposal: ProposalRecord;
  userId: string | null;
  now: number;
  /** Opens the canvas with this suggested change previewed on the given workflow (the page owns navigation). */
  onShowOnCanvas?: (workflowId: string) => void;
}

/** Rendered with `key={proposalId}`, so a refusal or a choice of changes made for one item never shows on the next. */
export function InboxDetail({ project, proposal, userId, now, onShowOnCanvas }: InboxDetailProps) {
  const headingId = useId();
  const changesId = useId();
  const statusId = useId();
  const gate = useCan("review_proposals");
  const accept = useAcceptProposal(project, proposal.proposalId);
  const acceptSelected = useAcceptSelectedProposal(project, proposal.proposalId);
  const reject = useRejectProposal(project, proposal.proposalId);
  // Read from the query client's mutation cache, so a choice still saving keeps every action disabled even after
  // switching to another item and back (this component is keyed by the item and remounts).
  const saving = useReviewSaving(project, proposal.proposalId);
  // The revision an accept creates: the one after the project's current revision, once the project has loaded.
  // The store's revision moves when a revision frame lands, so the label follows without a refetch.
  const currentRevision = useStudioStore((s) => (s.projectState?.project === project ? s.currentRevision : null));
  const nextRevision = currentRevision === null ? null : currentRevision + 1;
  const returning = useStudioStore((s) => s.inboxReview?.returning === true && s.inboxReview.proposalId === proposal.proposalId);
  const finishInboxReturn = useStudioStore((s) => s.finishInboxReturn);

  const pending = isPending(proposal);
  const done = outcome(proposal);
  const title = proposalTitle(proposal);
  const note = proposal.summary?.trim() ?? "";
  const plain = proposal.plainSummary?.trim() ?? "";
  const risk = riskTag(proposal);
  // Review fix 1: the files and imported APIs to read before accepting (story 3.1's code review), in full.
  const baseState = useStudioStore((s) => (s.projectState?.project === project ? s.projectState : null));
  const rows = useMemo(() => changeRows(proposal, baseState), [proposal, baseState]);
  const code = useMemo(() => codeReviewOf(proposal, baseState), [proposal, baseState]);
  const objects = useMemo(() => touchedObjects(rows), [rows]);
  const n = rows.length;
  const allIds = useMemo(() => rows.map((r) => r.id), [rows]);
  const [chosen, setChosen] = useState<string[]>(() => readChosenChanges(project, proposal.proposalId, allIds) ?? allIds);
  const choose = (ids: string[]) => {
    setChosen(ids);
    writeChosenChanges(project, proposal.proposalId, ids);
  };
  const chosenInOrder = allIds.filter((id) => chosen.includes(id));
  const allChosen = chosenInOrder.length === n;
  // The app moved on since the agent based its suggestion on it.
  const stale = pending && currentRevision !== null && proposal.baseRev < currentRevision ? staleSuggestion(proposal.baseRev, currentRevision) : null;
  const canvasWorkflow = pending && onShowOnCanvas ? canvasWorkflowOf(proposal) : null;

  const busy = saving !== null;
  const failure = accept.error ?? acceptSelected.error ?? reject.error;
  const refusal = failure
    ? describeAcceptRefusal(failure, {
        partial: failure === acceptSelected.error,
        named: (proposal.proposedState ?? null) as unknown as NamedWorkflows | null,
      })
    : null;
  const disabledReason = gate.reason ?? (busy ? "Studio is still saving your last choice." : "");
  const noneChosenReason = "Choose at least one change to accept.";
  const status = gate.reason
    ? gate.reason
    : n === 0
      ? NO_CHANGES
      : busy
        ? "Saving your choice."
        : chosenInOrder.length === 0
          ? noneChosenReason
          : n === 1
            ? "1 change"
            : `${chosenInOrder.length} of ${n} changes chosen`;

  const headingRef = useRef<HTMLHeadingElement>(null);
  const [announcement, setAnnouncement] = useState("");
  const wasPending = useRef(pending);
  useEffect(() => {
    if (wasPending.current && !pending) {
      setAnnouncement(outcomeSentence(proposal));
      // The actions just unmounted: focus would drop to the page, so it goes to the item's heading instead. Focus that
      // is somewhere else (the list) stays there.
      const active = document.activeElement;
      if (!active || active === document.body) headingRef.current?.focus();
    }
    wasPending.current = pending;
  }, [pending, proposal]);
  // Back from the canvas preview: focus lands on this item's heading (the shell's live region says "Back in Inbox").
  useEffect(() => {
    if (!returning) return;
    headingRef.current?.focus();
    finishInboxReturn();
  }, [returning, finishInboxReturn]);

  const resetErrors = () => {
    accept.reset();
    acceptSelected.reset();
    reject.reset();
  };

  const acceptedCount = proposal.status === "partially_accepted" && Array.isArray(proposal.acceptedOpIds) ? proposal.acceptedOpIds.length : null;
  const afterAccepting = pending
    ? `${nextRevision !== null ? `Revision ${nextRevision}` : "A new revision"}, not live until you deploy`
    : proposal.status === "rejected"
      ? "Nothing changed"
      : typeof proposal.acceptedRev === "number"
        ? `Revision ${proposal.acceptedRev}, not live until you deploy`
        : "A new revision";

  return (
    <article
      aria-labelledby={headingId}
      data-testid="inbox-detail"
      data-proposal-id={proposal.proposalId}
      data-status={proposal.status}
      className="flex min-w-0 flex-col gap-5 rounded-md elev-1 p-5"
    >
      <header className="flex min-w-0 flex-col gap-2">
        <p className="type-caption text-text-secondary">
          <span data-testid="inbox-detail-agent">{proposerName(proposal, userId)}</span>
          {" · "}
          <time dateTime={proposal.createdAt} title={absoluteTime(proposal.createdAt)} className="tabular-nums">
            {relativeAge(proposal.createdAt, now)}
          </time>
        </p>
        <h2
          ref={headingRef}
          id={headingId}
          tabIndex={-1}
          data-testid="inbox-detail-title"
          className="rounded-xs type-h2 text-text-primary outline-hidden focus-visible:focus-ring"
        >
          {title}
        </h2>
        {plain ? (
          <p data-testid="inbox-detail-plain-summary" className="type-body text-text-primary">
            {plain}
          </p>
        ) : null}
        {note && note !== title ? (
          <p data-testid="inbox-detail-summary" className="type-body whitespace-pre-line text-text-secondary">
            {note}
          </p>
        ) : null}
        {done ? (
          <p data-testid="inbox-detail-outcome" className="flex items-center gap-2 type-body text-text-secondary">
            <Tag status={done.status}>{done.word}</Tag>
            {acceptedCount !== null ? <span className="tabular-nums">{`${acceptedCount} of ${changeCount(proposal.ops.length)}`}</span> : null}
            {typeof proposal.acceptedRev === "number" ? <span className="tabular-nums">as revision {proposal.acceptedRev}</span> : null}
          </p>
        ) : null}
      </header>

      <dl data-testid="inbox-detail-facts" className="grid min-w-0 grid-cols-2 gap-x-6 gap-y-3 rounded-md elev-sunk px-4 py-3 type-body">
        <div className="flex min-w-0 flex-col gap-1">
          <dt className="type-caption text-text-secondary">Changes</dt>
          <dd data-testid="inbox-fact-changes" className="text-text-primary tabular-nums">
            {changeCount(n)}
          </dd>
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <dt className="type-caption text-text-secondary">Applies to</dt>
          <dd data-testid="inbox-fact-objects" className="break-words text-text-primary">
            {objectsLine(objects) || "The project"}
          </dd>
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <dt className="type-caption text-text-secondary">Based on</dt>
          <dd data-testid="inbox-fact-base" data-stale={stale ? "" : undefined} className="text-text-primary tabular-nums">
            {stale && currentRevision !== null ? `Revision ${proposal.baseRev}, now revision ${currentRevision}` : `Revision ${proposal.baseRev}`}
          </dd>
        </div>
        <div className="flex min-w-0 flex-col items-start gap-1">
          <dt className="type-caption text-text-secondary">Risk</dt>
          <dd data-testid="inbox-fact-risk" data-level={proposal.risk?.level ?? ""} className="flex min-w-0 items-start text-text-primary">
            {risk ? <Tag status={risk.status}>{risk.word}</Tag> : <span className="text-text-secondary">Not checked</span>}
          </dd>
        </div>
        <div className="col-span-2 flex min-w-0 flex-col gap-1">
          <dt className="type-caption text-text-secondary">{pending ? "After accepting" : "Result"}</dt>
          <dd data-testid="inbox-fact-after" className="text-text-primary tabular-nums">
            {afterAccepting}
          </dd>
        </div>
      </dl>

      {proposal.risk?.level === "risky" && proposal.risk.reasons.length > 0 ? (
        <div data-testid="inbox-detail-risk">
          <Callout variant="warn" title="Review this one with care.">
            <ul className="flex list-disc flex-col gap-1 pl-5">
              {proposal.risk.reasons.map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
          </Callout>
        </div>
      ) : null}

      {stale ? (
        <div data-testid="inbox-detail-stale">
          <Callout variant="warn" title={stale.title}>
            {stale.body}
          </Callout>
        </div>
      ) : null}

      {pending ? (
        <div data-testid="inbox-detail-callout">
          <Callout variant="info" title="Nothing changes until you accept.">
            Accepting adds the chosen changes to your app as one revision. It isn't live until you deploy.
          </Callout>
        </div>
      ) : null}

      <section aria-labelledby={changesId} className="flex min-w-0 flex-col gap-3">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <h3 id={changesId} className="type-label text-text-primary">
            <span className="tabular-nums">{changeCount(n)}</span>
          </h3>
          {canvasWorkflow ? (
            <Button data-testid="inbox-show-on-canvas" variant="ghost" size="dense" icon={GraphIcon} onClick={() => onShowOnCanvas?.(canvasWorkflow)}>
              Show on canvas
            </Button>
          ) : null}
        </div>
        <div data-testid="inbox-detail-changes">
          {n === 0 ? (
            <p data-testid="inbox-detail-no-changes" className="rounded-md elev-sunk px-4 py-6 type-body text-text-secondary">
              {NO_CHANGES}
            </p>
          ) : (
            <DiffList
              label={`Changes in ${title}`}
              changes={rows}
              selectable={pending && n > 1}
              selected={chosenInOrder}
              // A refusal stays in view while the choice is adjusted; the next accept (or another item) clears it.
              onSelectedChange={choose}
              // The reason is said once, in the action bar's status line.
              disabledReason={gate.reason ?? undefined}
              disabledReasonId={statusId}
            />
          )}
        </div>
        {code.assets || code.integrations ? (
          <div data-testid="inbox-detail-code" className="flex min-w-0 flex-col gap-4">
            <AssetsDiffSection assets={code.assets} />
            <IntegrationsDiffSection integrations={code.integrations} />
          </div>
        ) : null}
      </section>

      <p role="status" data-testid="inbox-detail-announcement" className="sr-only">
        {announcement}
      </p>

      {refusal ? (
        <div role="alert" data-testid="inbox-detail-error">
          <Callout variant="danger" title={refusal.sentence} details={refusal.details ?? undefined}>
            {refusal.reasons.length > 0 ? (
              <ul data-testid="inbox-detail-error-reasons" className="flex list-disc flex-col gap-1 pl-5">
                {refusal.reasons.map((reason) => (
                  <li key={reason}>{reason}</li>
                ))}
              </ul>
            ) : null}
          </Callout>
        </div>
      ) : null}

      {pending ? (
        <ActionBar label="Review this suggested change" status={status} statusId={statusId}>
          <Button
            data-testid="inbox-reject"
            icon={XIcon}
            loading={saving === "reject"}
            disabled={!gate.allowed || busy}
            disabledReason={disabledReason}
            reasonPlacement="tooltip"
            aria-describedby={statusId}
            onClick={() => {
              resetErrors();
              reject.mutate();
            }}
          >
            Reject
          </Button>
          {n === 0 ? null : allChosen ? (
            <Button
              data-testid="inbox-accept-all"
              variant="primary"
              icon={CheckIcon}
              loading={saving === "accept"}
              disabled={!gate.allowed || busy}
              disabledReason={disabledReason}
              reasonPlacement="tooltip"
              aria-describedby={statusId}
              onClick={() => {
                resetErrors();
                accept.mutate();
              }}
            >
              {acceptLabel(n, n, nextRevision)}
            </Button>
          ) : (
            <>
              <Button
                data-testid="inbox-accept-all"
                icon={CheckIcon}
                disabled={!gate.allowed || busy}
                disabledReason={disabledReason}
                reasonPlacement="tooltip"
                aria-describedby={statusId}
                onClick={() => {
                  resetErrors();
                  choose(allIds);
                  accept.mutate();
                }}
              >
                {`Accept all ${n}`}
              </Button>
              <Button
                data-testid="inbox-accept-selected"
                variant="primary"
                icon={CheckIcon}
                loading={saving === "accept"}
                disabled={!gate.allowed || busy || chosenInOrder.length === 0}
                disabledReason={disabledReason || noneChosenReason}
                reasonPlacement="tooltip"
                aria-describedby={statusId}
                onClick={() => {
                  resetErrors();
                  acceptSelected.mutate(chosenInOrder);
                }}
              >
                {acceptLabel(chosenInOrder.length, n, nextRevision)}
              </Button>
            </>
          )}
        </ActionBar>
      ) : null}
    </article>
  );
}
