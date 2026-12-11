import type { ReactNode } from "react";
import { PHONE_COPY } from "../copy/phone.ts";
import { useStudioStore } from "../store.ts";
import { ErrorState } from "../ui/error-state.tsx";
import type { ProjectLoadState } from "../useProjectLoad.ts";

// Story 13.5 (audit P1-13): when the project of the URL can't be loaded (a network error, no access, a removed project),
// the phone frame shows an error in its page area instead of the page, whose skeleton would otherwise wait for ever.
// Retry loads the project again; it is a read, so the route guard allows it (`data-phone-action="retry"`). Once the
// project's state is in the store the page shows, even if a later catch-up read fails (the socket keeps it live).

const RETRY = { "data-phone-action": "retry", "data-testid": "phone-load-retry" } as const;

function PhoneLoadError({ name, onRetry }: { name: string; onRetry: () => void }) {
  return (
    <div data-testid="phone-load-error" className="flex min-w-0 flex-col px-4 py-6">
      <ErrorState sentence={PHONE_COPY.loadFailed(name)} onRetry={onRetry} retryData={RETRY} />
    </div>
  );
}

/** The phone page of a project, or the load error while the project could not be loaded. */
export function PhoneProjectPage({ project, name, load, children }: { project: string; name: string; load: ProjectLoadState; children: ReactNode }) {
  const failed = useStudioStore((s) => load.status === "error" && s.projectState?.project !== project);
  return failed ? <PhoneLoadError name={name} onRetry={load.retry} /> : children;
}
