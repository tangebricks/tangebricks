import { describeError } from "../../copy/errors.ts";
import { PHONE_OVERVIEW_COPY as COPY } from "../../copy/phone-overview.ts";
import { readinessCopy, subjectOfIssue } from "../../copy/readiness.ts";
import type { NamedWorkflows } from "../../copy/readiness.ts";
import type { FailingWorkflow, LiveEnv, RailStop } from "../../pages/_shared/overview-state.ts";
import type { HealthFace } from "../../pages/_shared/deploy-face.ts";
import { allLiveSentence, fixTarget, productionNotDeployed } from "../../pages/_shared/overview-state.ts";
import type { StudioValidationIssue } from "../../types.ts";
import { ErrorState } from "../../ui/error-state.tsx";
import { Link } from "../../ui/link.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { Tag } from "../../ui/tag.tsx";

// Story 12.8: the phone Overview's sections (EXPERIENCE.md Overview at 390px). Read-only (AD-12): facts and links only.
// The one control is Retry after a failed read (a refetch, marked for the phone route guard).

const RETRY = { "data-phone-action": "retry" } as const;
const SECTION = "flex min-w-0 flex-col gap-3 px-4";

/** A failed read, with Retry. */
function SectionError({ sentence, error, onRetry, retrying }: { sentence: string; error: unknown; onRetry: () => void; retrying: boolean }) {
  const details = describeError(error).details;
  return <ErrorState sentence={sentence} onRetry={onRetry} retrying={retrying} retryData={RETRY} {...(details ? { details } : {})} />;
}

export interface PhoneStop {
  stop: RailStop;
  health: HealthFace;
}

export function StatusSection({
  stops,
  live,
  notLive,
  loading,
  error,
}: {
  stops: PhoneStop[];
  live: RailStop | null;
  notLive: number;
  loading: boolean;
  error: { error: unknown; onRetry: () => void; retrying: boolean } | null;
}) {
  const name = (env: LiveEnv) => COPY.status.environmentNames[env];
  return (
    <section aria-labelledby="phone-overview-status-title" data-testid="phone-overview-status" className={SECTION}>
      <h2 id="phone-overview-status-title" className="type-h2 text-text-primary">
        {COPY.status.title}
      </h2>
      {error ? (
        <SectionError sentence={COPY.status.error} {...error} />
      ) : loading ? (
        <Loading label={COPY.status.loading}>
          <Skeleton shape="control" className="w-full" />
          <Skeleton className="w-2/3" />
        </Loading>
      ) : stops.length === 0 ? (
        <p className="type-body text-text-secondary">{COPY.status.nothingDeployed}</p>
      ) : (
        <>
          <ul aria-label={COPY.status.title} className="flex min-w-0 flex-col gap-2 rounded-md elev-sunk p-2">
            {stops.map(({ stop, health }) => (
              <li
                key={stop.env}
                data-testid={`phone-overview-env-${stop.env}`}
                data-revision={stop.revision ?? ""}
                className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded px-3 py-2"
              >
                <span className="type-label text-text-primary">{name(stop.env)}</span>
                <span className="flex min-w-0 items-center gap-2">
                  <span className="type-mono text-text-secondary tabular-nums">
                    {stop.unknown ? COPY.status.revisionUnknown : stop.revision === null ? COPY.status.notDeployed : COPY.status.revision(stop.revision)}
                  </span>
                  <Tag status={health.status}>{health.word}</Tag>
                </span>
              </li>
            ))}
          </ul>
          <p data-testid="phone-overview-not-live" className="type-body text-text-secondary">
            {live === null
              ? COPY.status.nothingLive
              : notLive > 0
                ? COPY.status.notLive(notLive)
                : allLiveSentence(live, productionNotDeployed(stops.map((s) => s.stop)))}
          </p>
        </>
      )}
    </section>
  );
}

export function ContentsSection({
  project,
  bricks,
  workflows,
}: {
  project: string;
  bricks: ReadonlyArray<{ id: string; name: string; attention?: string }>;
  workflows: ReadonlyArray<{ id: string; name: string; attention?: string }>;
}) {
  return (
    <section aria-labelledby="phone-overview-contents-title" data-testid="phone-overview-contents" className={SECTION}>
      <h2 id="phone-overview-contents-title" className="type-h2 text-text-primary">
        {COPY.contents.title}
      </h2>
      <h3 className="type-label text-text-secondary">{COPY.contents.bricks}</h3>
      {bricks.length === 0 ? (
        <p className="type-body text-text-secondary">{COPY.contents.noBricks}</p>
      ) : (
        <ul aria-label={COPY.contents.bricks} data-testid="phone-overview-bricks" className="flex min-w-0 flex-col gap-1">
          {bricks.map((b) => (
            <li key={b.id} className="flex min-w-0 items-center justify-between gap-3 type-body text-text-primary">
              <span className="min-w-0 truncate">{b.name}</span>
              {b.attention ? <Tag status="warn">{b.attention}</Tag> : null}
            </li>
          ))}
        </ul>
      )}
      <h3 className="type-label text-text-secondary">{COPY.contents.workflows}</h3>
      {workflows.length === 0 ? (
        <p className="type-body text-text-secondary">{COPY.contents.noWorkflows}</p>
      ) : (
        <ul aria-label={COPY.contents.workflows} data-testid="phone-overview-workflows" className="flex min-w-0 flex-col gap-1">
          {workflows.map((w) => (
            <li key={w.id} className="flex min-w-0 items-center justify-between gap-3">
              {/* Story 12.10 gives the read-only step list; until then the workflow's URL says "Open on desktop". */}
              <Link
                to="/p/$project/workflows/$workflowId"
                params={{ project, workflowId: w.id }}
                data-testid={`phone-overview-workflow-${w.id}`}
                className="min-w-0 truncate type-body"
              >
                {w.name}
              </Link>
              {w.attention ? <Tag status="warn">{w.attention}</Tag> : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function AttentionSection({
  project,
  issues,
  named,
  failing,
}: {
  project: string;
  issues: readonly StudioValidationIssue[];
  named: NamedWorkflows | null;
  failing: readonly FailingWorkflow[];
}) {
  const count = issues.length + failing.length;
  return (
    <section aria-labelledby="phone-overview-attention-title" data-testid="phone-overview-attention" className={SECTION}>
      <h2 id="phone-overview-attention-title" className="type-h2 text-text-primary">
        {COPY.attention.title}
      </h2>
      {count === 0 ? (
        <p className="type-body text-text-secondary">{COPY.attention.none}</p>
      ) : (
        <ul className="flex min-w-0 flex-col gap-2">
          {issues.map((issue) => {
            const copy = readinessCopy(issue.code, subjectOfIssue(issue, named));
            const target = fixTarget(issue, project);
            return (
              <li
                key={issue.id}
                data-testid={`phone-overview-need-${issue.code}`}
                data-severity={issue.severity}
                className="flex min-w-0 flex-col gap-1 rounded-md elev-sunk px-3 py-3"
              >
                <p className="type-label text-text-primary">{copy.sentence}</p>
                <p className="type-body text-text-secondary">{copy.fix}</p>
                {/* In place of Fix: the object's own URL, which says to open it on a computer. */}
                {copy.known ? (
                  <Link {...target} aria-label={COPY.attention.openOnDesktopLabel(copy.sentence)} className="w-fit type-body">
                    {COPY.attention.openOnDesktop}
                  </Link>
                ) : null}
              </li>
            );
          })}
          {failing.map((w) => (
            <li
              key={`failing:${w.workflowId}`}
              data-testid={`phone-overview-failing-${w.workflowId}`}
              className="flex min-w-0 flex-col gap-1 rounded-md elev-sunk px-3 py-3"
            >
              <p className="type-label text-text-primary">{`${w.name} failed ${w.failedCount} ${w.failedCount === 1 ? "time" : "times"} in the last 24 hours.`}</p>
              <Link to="/p/$project/monitor" params={{ project }} aria-label={COPY.attention.openOnDesktopLabel(w.name)} className="w-fit type-body">
                {COPY.attention.openOnDesktop}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export interface ActivityRow {
  id: string;
  title: string;
  secondary: string;
  meta: string;
}

export function ActivitySection({
  project,
  rows,
  loading,
  error,
}: {
  project: string;
  rows: readonly ActivityRow[];
  loading: boolean;
  error: { error: unknown; onRetry: () => void; retrying: boolean } | null;
}) {
  return (
    <section aria-labelledby="phone-overview-activity-title" data-testid="phone-overview-activity" className={SECTION}>
      <h2 id="phone-overview-activity-title" className="type-h2 text-text-primary">
        {COPY.activity.title}
      </h2>
      {error ? (
        <SectionError sentence={COPY.activity.error} {...error} />
      ) : loading ? (
        <Loading label={COPY.activity.loading}>
          <Skeleton className="w-full" />
          <Skeleton className="w-2/3" />
        </Loading>
      ) : rows.length === 0 ? (
        <p className="type-body text-text-secondary">{COPY.activity.empty}</p>
      ) : (
        <ul aria-label={COPY.activity.title} className="flex min-w-0 flex-col gap-1">
          {rows.map((row) => (
            <li key={row.id} data-testid={`phone-overview-activity-${row.id}`} className="flex min-w-0 flex-col gap-0.5 py-1">
              {row.id.startsWith("rev:") ? (
                <Link to="/p/$project/history/$revision" params={{ project, revision: row.id.slice(4) }} className="min-w-0 truncate type-body">
                  {row.title}
                </Link>
              ) : row.id.startsWith("deploy:") ? (
                <Link to="/p/$project/history" params={{ project }} search={{ deploy: row.id.replace(/^deploy:/, "") }} className="min-w-0 truncate type-body">
                  {row.title}
                </Link>
              ) : (
                // Story 12.15: an approval decision is a line of its own; the phone History lists it without a screen.
                <span className="min-w-0 truncate type-body text-text-primary">{row.title}</span>
              )}
              <span className="type-caption text-text-secondary">{`${row.secondary} · ${row.meta}`}</span>
            </li>
          ))}
        </ul>
      )}
      <Link to="/p/$project/history" params={{ project }} data-testid="phone-overview-history" className="w-fit type-body">
        {COPY.activity.viewAll}
      </Link>
    </section>
  );
}
