import { RocketLaunchIcon, TrayIcon, WrenchIcon } from "@phosphor-icons/react";
import type { Icon } from "@phosphor-icons/react";
import { Button } from "../../ui/button.tsx";
import { ErrorState } from "../../ui/error-state.tsx";
import type { ErrorStateProps } from "../../ui/error-state.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { Tag } from "../../ui/tag.tsx";
import type { Status } from "../../ui/tag.tsx";
import { actionLabel, changes, changesNotLive, envName, statusSentence } from "./state.ts";
import type { NextAction, RailStop } from "./state.ts";

// Story 8.8 (EXPERIENCE.md Overview, status panel): a plain sentence on where the app stands and one next action, with
// the revision rail under it (what each environment runs against the latest revision). Exactly one primary action
// (review fix 3): when the next action is something else (a Fix, a Review), changes that aren't live are a plain fact
// under the rail, never a second deploy button. An action the person's role doesn't allow is shown disabled, with the
// role helper's reason (AD-13).

const ACTION_ICON: Partial<Record<NextAction["kind"], Icon>> = { fix: WrenchIcon, review: TrayIcon, try: RocketLaunchIcon, deploy: RocketLaunchIcon };

/** An action and why it can't be used, if it can't. */
interface GatedAction {
  onClick: () => void;
  disabledReason: string | null;
}

export interface StatusPanelProps {
  action: NextAction;
  /** The first blocking issue, in plain words (for the "fix" action's sentence). */
  firstIssue?: string;
  /** True while what the action depends on is still loading. */
  loading: boolean;
  /** The deploy state could not load: an inline error with Retry in place of the rail. */
  deployError: ErrorStateProps | null;
  latestRevision: number;
  stops: RailStop[];
  live: RailStop | null;
  /** The next action's click and gate (not used for "all-good" and "unknown"). */
  primary: GatedAction;
  /** The quiet secondary action when all is good: opens History. */
  onSeeHistory: () => void;
}

function stopTag(stop: RailStop, latest: number): { status: Status; word: string } {
  if (stop.unknown) return { status: "neutral", word: "Revision unknown" };
  if (stop.revision === null) return { status: "neutral", word: "Not deployed" };
  const behind = latest - stop.revision;
  if (behind <= 0) return { status: "ok", word: "Up to date" };
  return { status: "warn", word: `${changes(behind)} behind` };
}

function RevisionRail({ stops, latest, live }: { stops: RailStop[]; latest: number; live: RailStop | null }) {
  return (
    <ol aria-label="Where your app runs" data-testid="overview-revision-rail" className="flex min-w-0 flex-wrap items-stretch gap-2 rounded-md elev-sunk p-2">
      {stops.map((stop) => {
        const tag = stopTag(stop, latest);
        return (
          <li
            key={stop.env}
            data-testid={`overview-rail-${stop.env}`}
            data-revision={stop.revision ?? ""}
            data-live={live?.env === stop.env ? "true" : undefined}
            className="flex min-w-0 items-center gap-3 rounded px-3 py-2"
          >
            <span className="type-label text-text-primary">{envName(stop.env)}</span>
            <span className="type-mono text-text-secondary tabular-nums">{stop.unknown ? "r?" : stop.revision === null ? "none" : `r${stop.revision}`}</span>
            <Tag status={tag.status}>{tag.word}</Tag>
            {live?.env === stop.env ? <span className="type-caption text-text-secondary">Live</span> : null}
          </li>
        );
      })}
      <li data-testid="overview-rail-latest" data-revision={latest} className="flex min-w-0 items-center gap-3 rounded px-3 py-2">
        <span className="type-label text-text-primary">Latest</span>
        <span className="type-mono text-text-secondary tabular-nums">r{latest}</span>
      </li>
    </ol>
  );
}

export function StatusPanel(props: StatusPanelProps) {
  const { action, firstIssue, loading, deployError, latestRevision, stops, live, primary, onSeeHistory } = props;
  const label = actionLabel(action);
  const notLive = changesNotLive(latestRevision, live);
  // Changes not live while the action is something else: said under the rail, with no button competing with the action.
  const notLiveFact = (action.kind === "fix" || action.kind === "review") && stops.length > 0 && notLive > 0;

  return (
    <section
      aria-labelledby="overview-status-title"
      data-testid="overview-status"
      data-next-action={loading ? "loading" : action.kind}
      className="flex min-w-0 flex-col gap-4 rounded-md elev-1 p-4"
    >
      <h2 id="overview-status-title" className="sr-only">
        Where your app stands
      </h2>
      {loading ? (
        <Loading label="Loading where your app stands">
          <Skeleton className="w-2/3" />
          <Skeleton shape="control" className="w-40" />
        </Loading>
      ) : (
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-4">
          <p data-testid="overview-status-sentence" className="min-w-0 flex-1 type-lead text-text-primary">
            {action.kind === "unknown" && deployError ? "Studio couldn't check where your app runs." : statusSentence(action, firstIssue)}
          </p>
          {label ? (
            <Button
              variant="primary"
              data-testid="overview-next-action"
              icon={ACTION_ICON[action.kind]}
              onClick={primary.onClick}
              disabled={primary.disabledReason !== null}
              disabledReason={primary.disabledReason ?? ""}
            >
              {label}
            </Button>
          ) : action.kind === "all-good" ? (
            <Button variant="ghost" data-testid="overview-secondary-action" onClick={onSeeHistory}>
              See recent changes
            </Button>
          ) : null}
        </div>
      )}
      {deployError ? (
        <div data-testid="overview-deploy-error" className="rounded-md elev-sunk px-4 py-4">
          <ErrorState {...deployError} />
        </div>
      ) : loading || stops.length === 0 ? null : (
        <div className="flex min-w-0 flex-col gap-2">
          <RevisionRail stops={stops} latest={latestRevision} live={live} />
          {notLiveFact ? (
            <p data-testid="overview-rail-not-live" className="type-body text-text-secondary">
              {`${changes(notLive)} ${notLive === 1 ? "is" : "are"} not live yet. Deploy once the action above is done.`}
            </p>
          ) : null}
        </div>
      )}
    </section>
  );
}
