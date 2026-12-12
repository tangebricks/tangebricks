import { Callout } from "../ui/callout.tsx";

// Story 7.9: the offline banner, under the top bar while Studio is offline. It is the warn callout (component-specs 15):
// one sentence on what happened and what still holds, never dismissible while offline, gone as soon as Studio
// reconnects. The live region is always mounted, so screen readers hear it appear; while online it is empty and takes
// no space, so the only layout change is the banner's own height. Props only: StudioShell passes the sync status.

export const OFFLINE_TITLE = "You're offline.";
export const OFFLINE_BODY = "Changes you make now won't be saved until Studio reconnects.";

export function OfflineBanner({ offline }: { offline: boolean }) {
  return (
    <div role="status" aria-live="polite" data-testid="offline-banner-region" className="shrink-0">
      {offline ? (
        <div data-testid="offline-banner" className="border-b border-border-1 px-4 py-2">
          <Callout variant="warn" title={OFFLINE_TITLE}>
            {OFFLINE_BODY}
          </Callout>
        </div>
      ) : null}
    </div>
  );
}
