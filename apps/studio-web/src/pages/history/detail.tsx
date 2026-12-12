import { ArrowCounterClockwiseIcon, ClockCounterClockwiseIcon, FlowArrowIcon } from "@phosphor-icons/react";
import { AssetsDiffSection } from "../../components/AssetsDiffSection.tsx";
import { IntegrationsDiffSection } from "../../components/IntegrationsDiffSection.tsx";
import { summarizeDiff } from "@tangebricks/blueprint";
import type { PlainSummary } from "@tangebricks/blueprint";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { describeError } from "../../copy/errors.ts";
import { timelineChangeNames } from "../../copy/change-names.ts";
import { useCan } from "../../data/permissions.ts";
import { useRevert, useRevisionDiff } from "../../data/revisions.ts";
import type { RevertRequest } from "../../data/revisions.ts";
import type { People } from "../../data/people.ts";
import type { TimelineApproval, TimelineChange, TimelineDeploy } from "../../data/timeline.ts";
import { useStudioStore } from "../../store.ts";
import { Button } from "../../ui/button.tsx";
import { ConfirmDialog } from "../../ui/dialog.tsx";
import { ErrorState } from "../../ui/error-state.tsx";
import { Field } from "../../ui/field.tsx";
import { Select } from "../../ui/select.tsx";
import type { SelectOption } from "../../ui/select.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { Tag } from "../../ui/tag.tsx";
import { absoluteTime, relativeAge } from "../../copy/time.ts";
import {
  approvalRequester,
  approvalResult,
  approvalTitle,
  authorName,
  changeCredit,
  changeTitle,
  deployResult,
  deployTitle,
  envWords,
  revertConsequence,
} from "./items.ts";

// Story 8.7 (EXPERIENCE.md History): the selected row's detail. A change shows what it did in plain words (the plain
// summary of its semantic diff, from the diff endpoint), then its actions: Undo on the latest revision only, Revert to
// this on an older one (a confirm that names what changes), both gated by `can("edit_blueprint")` with the reason shown.
// A refusal from the server (a conflict: someone changed the project since) shows as a card with the copy module's
// sentence, Try again, and the code under Details (AD-10). Compare picks any other revision and shows the change between
// the two, and Show on canvas opens the canvas's compare mode for them. A deploy shows where it went, how it ended, and a way to its revision.

const NO_COMPARE = "none";

function Meta({ children }: { children: ReactNode }) {
  return <p className="type-caption text-text-secondary">{children}</p>;
}

function When({ at, now }: { at: string; now: number }) {
  return (
    <time dateTime={at} title={absoluteTime(at)} className="tabular-nums">
      {relativeAge(at, now)}
    </time>
  );
}

/** A plain summary: the sentence, then a line per change when there are several. */
function PlainChange({ summary, testId }: { summary: PlainSummary; testId: string }) {
  return (
    <div data-testid={testId} className="flex min-w-0 flex-col gap-2">
      <p className="type-body text-text-primary">{summary.sentence}.</p>
      {summary.details.length > 0 ? (
        <ul className="flex min-w-0 flex-col gap-px rounded-md elev-sunk p-1">
          {summary.details.map((line) => (
            <li key={line} className="min-w-0 rounded px-3 py-2 type-body break-words text-text-secondary">
              {line}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** The plain summary of the diff between two revisions, with its loading and error states. */
function DiffSummary({ project, from, to, label, testId }: { project: string; from: number; to: number; label: string; testId: string }) {
  const diff = useRevisionDiff(project, from, to);
  const summary = useMemo(() => (diff.data ? summarizeDiff(diff.data.diff) : null), [diff.data]);
  if (diff.isError) {
    const failure = describeError(diff.error);
    return (
      <ErrorState
        sentence={failure.text}
        {...(failure.details ? { details: failure.details } : {})}
        onRetry={() => void diff.refetch()}
        retrying={diff.isFetching}
      />
    );
  }
  if (!summary) {
    return (
      <Loading label={label}>
        <Skeleton className="w-2/3" />
        <Skeleton className="w-1/2" />
      </Loading>
    );
  }
  // Story 8.5 (review fix 1): the public page files and imported APIs in full, so the code an approval covers can be
  // read here (the approval's "Read the files in History" opens this revision).
  const assets = diff.data?.diff.assets;
  const integrations = diff.data?.diff.integrations;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <PlainChange summary={summary} testId={testId} />
      <AssetsDiffSection assets={assets} />
      <IntegrationsDiffSection integrations={integrations} />
    </div>
  );
}

export interface RevisionDetailProps {
  project: string;
  change: TimelineChange;
  /** Every change in the timeline, newest first: the revisions Compare offers. */
  changes: readonly TimelineChange[];
  /** The newest revision the person sees: Undo shows on it only, and a revert is based on it. */
  latest: number;
  /** The revision compared with this one (`?compare=`), when one is picked. */
  compare: number | null;
  onCompare: (revision: number | null) => void;
  /** A revert made a new revision: the page selects it. */
  onReverted: (revision: number) => void;
  /** After a conflict: the page reads the timeline again and shows its latest change. Nothing is sent again. */
  onReviewLatest: () => void;
  /** The heading takes focus once shown (the revision a revert made, or the latest after a conflict). */
  focusHeading?: boolean;
  onHeadingFocused?: () => void;
  userId: string | null;
  /** Story 12.15: the org's people, so authors are named, never shown by id. */
  people?: People;
  now: number;
}

/** The code a refused request carries (src/api.ts StudioApiError). */
function codeOf(error: unknown): string | null {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : null;
}

/** Rendered with `key={revision}`, so a refusal shown for one change never shows on the next. */
export function RevisionDetail({
  project,
  change,
  changes,
  latest,
  compare,
  onCompare,
  onReverted,
  onReviewLatest,
  focusHeading = false,
  onHeadingFocused,
  userId,
  people,
  now,
}: RevisionDetailProps) {
  const headingId = useId();
  const changedId = useId();
  const compareId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const gate = useCan("edit_blueprint");
  const revert = useRevert(project);
  const isLatest = change.revision === latest;
  // The confirm's base: the latest revision when the person opened it. What it names and what it sends both use it.
  const [openedAt, setOpenedAt] = useState<number | null>(null);
  const base = openedAt ?? latest;
  // A newer revision came in while the confirm was open: the person never saw what going back would undo now.
  const stale = openedAt !== null && latest !== openedAt;
  // What going back to this revision changes: the diff from the base to it, named in the confirm.
  const back = useRevisionDiff(project, isLatest ? null : base, isLatest ? null : change.revision);
  const backSummary = useMemo(() => (back.data ? summarizeDiff(back.data.diff) : null), [back.data]);
  // Exactly what was sent when the person acted; Try again sends it again unchanged, never with a newer base.
  const [lastRequest, setLastRequest] = useState<RevertRequest | null>(null);
  const failure = revert.error ? describeError(revert.error) : null;
  const conflict = codeOf(revert.error) === "CONFLICT";

  useEffect(() => {
    if (!focusHeading) return;
    headingRef.current?.focus();
    onHeadingFocused?.();
  }, [focusHeading]);

  const run = (request: RevertRequest) => {
    setLastRequest(request);
    revert.mutate(request, { onSuccess: (result) => onReverted(result.revision) });
  };

  const busy = revert.isPending;
  // Story 13.3: workflows and steps by name, as the list names them.
  const workflows = useStudioStore((s) => s.projectState?.workflows);
  const names = useMemo(() => timelineChangeNames(workflows, changes), [workflows, changes]);
  const workingOut = !isLatest && back.isPending && back.fetchStatus !== "idle";
  const disabledReason = gate.reason ?? (busy ? "Studio is still saving your last change." : workingOut ? "Studio is working out what this would change." : "");

  const compareOptions: SelectOption[] = [
    { value: NO_COMPARE, label: "Don't compare" },
    ...changes
      .filter((c) => c.revision !== change.revision)
      .map((c) => ({ value: String(c.revision), label: `Revision ${c.revision}: ${changeTitle(c, names)}` })),
  ];

  return (
    <article
      aria-labelledby={headingId}
      data-testid="history-detail"
      data-kind="change"
      data-revision={change.revision}
      className="flex min-w-0 flex-col gap-5 rounded-md elev-1 p-5"
    >
      <header className="flex min-w-0 flex-col gap-2">
        <Meta>
          <span data-testid="history-detail-author">{changeCredit(change, userId, people)}</span>
          {" · "}
          <When at={change.at} now={now} />
          {" · "}
          <span className="tabular-nums">revision {change.revision}</span>
        </Meta>
        <h2
          id={headingId}
          ref={headingRef}
          tabIndex={-1}
          data-testid="history-detail-title"
          className="rounded-xs type-h2 text-text-primary outline-hidden focus-visible:focus-ring"
        >
          {changeTitle(change, names)}
        </h2>
        {isLatest ? (
          <p>
            <Tag status="info">Latest</Tag>
          </p>
        ) : null}
      </header>

      <section aria-labelledby={changedId} className="flex min-w-0 flex-col gap-2">
        <h3 id={changedId} className="type-label text-text-primary">
          What this changed
        </h3>
        {change.revision > 0 ? (
          <DiffSummary project={project} from={change.parentRevision} to={change.revision} label="Loading what this changed" testId="history-detail-diff" />
        ) : null}
      </section>

      {failure ? (
        <div
          role="alert"
          data-testid="history-conflict"
          data-code={failure.details ?? undefined}
          className="flex min-w-0 flex-col gap-2 rounded-md elev-sunk p-4"
        >
          <p className="type-label text-text-primary">{isLatest ? "This change wasn't undone." : `Your app didn't go back to revision ${change.revision}.`}</p>
          <ErrorState
            sentence={failure.serverMessage && failure.serverMessage !== failure.text ? `${failure.text} ${failure.serverMessage}` : failure.text}
            {...(failure.details ? { details: failure.details } : {})}
            // A conflict means someone changed the project since: sending the same request again would be refused
            // again, and sending it with the newer base would undo a change the person hasn't seen. So the person
            // reviews the latest change first. Any other refusal is retried exactly as it was sent.
            {...(conflict ? { retryLabel: "Review the latest change" } : {})}
            onRetry={() => {
              if (conflict) {
                revert.reset();
                onReviewLatest();
              } else if (lastRequest !== null) {
                run(lastRequest);
              }
            }}
            retrying={busy}
          />
        </div>
      ) : null}

      <footer className="flex min-w-0 flex-wrap items-center justify-end gap-2">
        {isLatest ? (
          <Button
            data-testid="history-undo"
            variant="primary"
            icon={ArrowCounterClockwiseIcon}
            loading={busy}
            disabled={!gate.allowed || busy}
            disabledReason={disabledReason}
            onClick={() => run({ targetRevision: change.parentRevision, baseRevision: latest })}
          >
            Undo this change
          </Button>
        ) : (
          <>
            <Button
              data-testid="history-revert"
              variant="primary"
              icon={ClockCounterClockwiseIcon}
              loading={busy}
              disabled={!gate.allowed || busy || workingOut}
              disabledReason={disabledReason}
              onClick={() => setOpenedAt(latest)}
            >
              Revert to this
            </Button>
            <ConfirmDialog
              open={openedAt !== null}
              onOpenChange={(open) => {
                if (!open) setOpenedAt(null);
              }}
              title={`Go back to revision ${change.revision}?`}
              consequence={
                stale ? (
                  <span role="alert" data-testid="history-revert-stale">
                    Someone made a new change (revision {latest}) while this was open. Close this and choose Revert to this again to see what going back would
                    change now.
                  </span>
                ) : (
                  revertConsequence(change.revision, base, backSummary)
                )
              }
              confirmLabel={stale ? "Close" : `Revert to revision ${change.revision}`}
              onConfirm={() => {
                // Only what the person saw is sent: the base the confirm was opened on. A newer revision only closes it.
                // AD-13: the gate is asked again where the confirm acts.
                if (!stale && openedAt !== null && gate.allowed) run({ targetRevision: change.revision, baseRevision: openedAt });
              }}
            />
          </>
        )}
      </footer>

      <section aria-labelledby={compareId} className="flex min-w-0 flex-col gap-3">
        <h3 id={compareId} className="type-label text-text-primary">
          Compare
        </h3>
        <Field label="Compare with" helper="Pick another revision to see what changed between the two.">
          <Select
            options={compareOptions}
            value={compare !== null ? String(compare) : NO_COMPARE}
            onValueChange={(value) => onCompare(value && value !== NO_COMPARE ? Number(value) : null)}
            className="max-w-sheet-width"
          />
        </Field>
        {compare !== null && compare !== change.revision ? (
          <div data-testid="history-compare" className="flex min-w-0 flex-col gap-2">
            <Meta>
              <span className="tabular-nums">
                From revision {Math.min(compare, change.revision)} to revision {Math.max(compare, change.revision)}
              </span>
            </Meta>
            <DiffSummary
              project={project}
              from={Math.min(compare, change.revision)}
              to={Math.max(compare, change.revision)}
              label="Loading the comparison"
              testId="history-compare-diff"
            />
            <Button
              data-testid="history-compare-on-canvas"
              icon={FlowArrowIcon}
              onClick={() => void useStudioStore.getState().startCanvasVisualDiff(compare, change.revision)}
              className="self-start"
            >
              Show on canvas
            </Button>
          </div>
        ) : null}
      </section>
    </article>
  );
}

export interface DeployDetailProps {
  deploy: TimelineDeploy;
  /** Opens the deployed revision's row, when the timeline has it. */
  onShowRevision: ((revision: number) => void) | null;
  userId: string | null;
  /** Story 12.15: the org's people, so authors are named, never shown by id. */
  people?: People;
  now: number;
}

export function DeployDetail({ deploy, onShowRevision, userId, people, now }: DeployDetailProps) {
  const headingId = useId();
  const result = deployResult(deploy);
  return (
    <article
      aria-labelledby={headingId}
      data-testid="history-detail"
      data-kind="deploy"
      data-deploy-id={deploy.deployId}
      className="flex min-w-0 flex-col gap-5 rounded-md elev-1 p-5"
    >
      <header className="flex min-w-0 flex-col gap-2">
        <Meta>
          <span data-testid="history-detail-author">{authorName(deploy.actor, userId, people)}</span>
          {" · "}
          <When at={deploy.at} now={now} />
        </Meta>
        <h2 id={headingId} data-testid="history-detail-title" className="type-h2 text-text-primary">
          {deployTitle(deploy)}
        </h2>
        <p className="flex items-center gap-2 type-body text-text-secondary">
          <Tag status={result.status}>{result.word}</Tag>
          <span>To {envWords(deploy.env)}</span>
        </p>
      </header>
      {deploy.revision !== null && onShowRevision ? (
        <footer className="flex min-w-0 flex-wrap items-center justify-end gap-2">
          <Button data-testid="history-show-revision" onClick={() => onShowRevision(deploy.revision ?? 0)}>
            Show revision {deploy.revision}
          </Button>
        </footer>
      ) : null}
    </article>
  );
}

export interface ApprovalDetailProps {
  approval: TimelineApproval;
  /** Opens the revision the request was for, when the timeline has it. */
  onShowRevision: ((revision: number) => void) | null;
  userId: string | null;
  people?: People;
  now: number;
}

/** Story 12.15: a decided approval request: what was asked, who decided and when, and who asked. */
export function ApprovalDetail({ approval, onShowRevision, userId, people, now }: ApprovalDetailProps) {
  const headingId = useId();
  return (
    <article
      aria-labelledby={headingId}
      data-testid="history-detail"
      data-kind="approval"
      data-approval-id={approval.approvalId}
      className="flex min-w-0 flex-col gap-5 rounded-md elev-1 p-5"
    >
      <header className="flex min-w-0 flex-col gap-2">
        <Meta>
          <span data-testid="history-detail-author">{authorName(approval.actor, userId, people)}</span>
          {" · "}
          <When at={approval.at} now={now} />
        </Meta>
        <h2 id={headingId} data-testid="history-detail-title" className="type-h2 text-text-primary">
          {approvalTitle(approval)}
        </h2>
        <p className="flex items-center gap-2 type-body text-text-secondary">
          <Tag status={approvalResult(approval).status}>{approvalResult(approval).word}</Tag>
          <span data-testid="history-detail-requester">Asked by {approvalRequester(approval)}</span>
        </p>
      </header>
      {onShowRevision ? (
        <footer className="flex min-w-0 flex-wrap items-center justify-end gap-2">
          <Button data-testid="history-show-revision" onClick={() => onShowRevision(approval.revision)}>
            Show revision {approval.revision}
          </Button>
        </footer>
      ) : null}
    </article>
  );
}
