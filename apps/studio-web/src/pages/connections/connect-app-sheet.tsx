import { ArrowsClockwiseIcon, PlugsConnectedIcon } from "@phosphor-icons/react";
import { CONNECTIONS_COPY } from "../../copy/connections.ts";
import type { DescribedError } from "../../copy/errors.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { ExternalLink } from "../../ui/link.tsx";
import { Sheet, SheetSection } from "../../ui/sheet.tsx";

// Story 11.10 (EXPERIENCE.md Connections; epic R9): connecting an app with OAuth, honestly. The sheet lists the catalog's
// apps that sign in with OAuth; Connect asks the API to start the sign-in and shows where to go ("Continue to Slack", a
// new tab) and "Check again", which loads the connections list. The app shows as connected only once that list has it;
// until then the sheet says it is still waiting. Re-authorize opens the sheet at the same waiting step.

export type ConnectStep =
  | { kind: "pick" }
  | {
      kind: "waiting";
      app: string;
      ref: string;
      authorizeUrl: string;
      reauthorize: boolean;
      checked: "no" | "waiting" | "connected";
      /** The server's time when this sign-in began: only a sign-in the API records after it (`authorizedAt`) counts. */
      startedAt: string;
    };

export interface ConnectAppSheetProps {
  step: ConnectStep;
  apps: string[];
  appName: (app: string) => string;
  /** The app whose sign-in is starting, if one is. */
  starting: string | null;
  checking: boolean;
  failure: { title: string; error: DescribedError } | null;
  onPick: (app: string) => void;
  onCheckAgain: () => void;
  onClose: () => void;
}

export function ConnectAppSheet({ step, apps, appName, starting, checking, failure, onPick, onCheckAgain, onClose }: ConnectAppSheetProps) {
  const copy = CONNECTIONS_COPY.connectSheet;
  const waiting = step.kind === "waiting" ? step : null;
  const name = waiting ? appName(waiting.app) : "";
  const connected = waiting?.checked === "connected";

  return (
    <Sheet
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={waiting?.reauthorize ? copy.reauthorizeTitle(name) : copy.title}
      description={copy.description}
      footer={
        connected ? (
          <Button variant="primary" data-testid="oauth-done" onClick={onClose}>
            {copy.done}
          </Button>
        ) : (
          <Button variant="secondary" onClick={onClose}>
            {CONNECTIONS_COPY.cancel}
          </Button>
        )
      }
    >
      <div data-testid="connect-app-sheet" data-step={waiting ? (connected ? "connected" : "waiting") : "pick"} className="contents">
        {failure ? (
          <div role="alert" data-testid="connect-app-error">
            <Callout variant="danger" title={failure.title} {...(failure.error.details ? { details: failure.error.details } : {})}>
              {failure.error.text}
            </Callout>
          </div>
        ) : null}
        {waiting ? (
          <SheetSection title={copy.signIn(name)}>
            {connected ? (
              <div data-testid="oauth-connected">
                <Callout variant="success" title={copy.connected(name)}>
                  {copy.connectedBody}
                </Callout>
              </div>
            ) : (
              <div className="flex min-w-0 flex-col gap-4">
                <p className="type-body text-text-secondary">{copy.waitingBody}</p>
                <div className="flex min-w-0 flex-wrap items-center gap-4">
                  <ExternalLink href={waiting.authorizeUrl} data-testid="oauth-continue-link" className="type-label">
                    {copy.continueTo(name)}
                  </ExternalLink>
                  <Button data-testid="oauth-check-again" icon={ArrowsClockwiseIcon} loading={checking} onClick={onCheckAgain}>
                    {copy.checkAgain}
                  </Button>
                </div>
                {waiting.checked === "waiting" ? (
                  <div role="status" data-testid="oauth-still-waiting">
                    <Callout variant="info" title={copy.stillWaiting(name)}>
                      {copy.stillWaitingBody}
                    </Callout>
                  </div>
                ) : null}
              </div>
            )}
          </SheetSection>
        ) : (
          <SheetSection title={copy.pick}>
            {apps.length === 0 ? (
              <p className="type-body text-text-secondary">{copy.none}</p>
            ) : (
              <ul className="flex min-w-0 flex-col divide-y divide-border-1 rounded-md elev-sunk">
                {apps.map((app) => (
                  <li key={app} className="flex min-w-0 items-center justify-between gap-4 px-4 py-2">
                    <span className="truncate type-body text-text-primary">{appName(app)}</span>
                    <Button size="dense" data-testid={`connect-app-${app}`} icon={PlugsConnectedIcon} loading={starting === app} onClick={() => onPick(app)}>
                      {copy.connectApp(appName(app))}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </SheetSection>
        )}
      </div>
    </Sheet>
  );
}
