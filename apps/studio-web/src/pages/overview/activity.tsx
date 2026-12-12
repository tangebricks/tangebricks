import { ClockCounterClockwiseIcon } from "@phosphor-icons/react";
import type { ErrorStateProps } from "../../ui/error-state.tsx";
import { Link } from "../../ui/link.tsx";
import { List } from "../../ui/list-row.tsx";
import type { ListRowItem } from "../../ui/list-row.tsx";

// Story 8.8 (EXPERIENCE.md Overview, Recent activity): the latest changes and deploys from the shared timeline hook
// (src/data/timeline.ts, the one History reads), newest first, the author as You or the agent's name. A row opens that
// change or deploy in History. A timeline that failed to load shows a small error with Retry; the rest of the page stays.

export interface RecentActivityProps {
  project: string;
  search: { env?: "production" | "sandbox" };
  rows: ListRowItem[];
  loading: boolean;
  error: ErrorStateProps | undefined;
  /** Opens a row's change or deploy in History. */
  onOpen: (id: string) => void;
  onOpenHistory: () => void;
}

export function RecentActivity({ project, search, rows, loading, error, onOpen, onOpenHistory }: RecentActivityProps) {
  return (
    <section aria-labelledby="overview-activity-title" data-testid="overview-activity" className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 items-baseline justify-between gap-3">
        <h2 id="overview-activity-title" className="type-h2 text-text-primary">
          Recent activity
        </h2>
        <Link to="/p/$project/history" params={{ project }} search={search} className="type-body">
          View all in History
        </Link>
      </div>
      <List
        label="Recent activity"
        items={rows}
        density="two-line"
        loading={loading}
        error={error}
        // A click, Enter or Space opens the row in History; moving with the arrow keys only moves.
        onSelect={(id, how) => {
          if (how === "pick") onOpen(id);
        }}
        empty={{
          title: "Changes and deploys show here as they happen.",
          body: "Nothing has changed in this project yet.",
          action: { label: "Open History", icon: ClockCounterClockwiseIcon, onClick: onOpenHistory },
        }}
      />
    </section>
  );
}
