import { ArrowsClockwiseIcon, PlugsConnectedIcon } from "@phosphor-icons/react";
import { CONNECTIONS_COPY } from "../../copy/connections.ts";
import type { DescribedError } from "../../copy/errors.ts";
import type { OAuthClients } from "../../data/oauth-clients.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { ErrorState } from "../../ui/error-state.tsx";
import { ExternalLink } from "../../ui/link.tsx";
import { Sheet, SheetSection } from "../../ui/sheet.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { OAuthClientForm } from "./oauth-client-form.tsx";

// Story 11.10 (EXPERIENCE.md Connections; epic R9): connecting an app with OAuth, honestly. The sheet lists the catalog's
// apps that sign in with OAuth; Connect asks the API to start the sign-in and shows where to go ("Continue to Slack", a
// new tab) and "Check again", which loads the connections list. The app shows as connected only once that list has it;
// until then the sheet says it is still waiting. Re-authorize opens the sheet at the same waiting step.

export type ConnectStep =
  | { kind: "pick" }
  /** What signing in to the app needs; `resume` goes on with the sign-in that asked for it once a client is saved. */
  | { kind: "client"; app: string; resume: { ref?: string } | null }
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
  orgId: string | null;
  clients: { data: OAuthClients | null; error: DescribedError | null; retrying: boolean; retry: () => void };
  appName: (app: string) => string;
  /** The app whose sign-in is starting, if one is. */
  starting: string | null;
  checking: boolean;
  failure: { title: string; error: DescribedError } | null;
  onPick: (app: string, ref?: string) => void;
  onStep: (step: ConnectStep) => void;
  onSaveKey: (app: string) => void;
  onCheckAgain: () => void;
  onClose: () => void;
}

export function ConnectAppSheet(props: ConnectAppSheetProps) {
  const { step, apps, orgId, clients, appName, starting, checking, failure, onPick, onStep, onSaveKey, onCheckAgain, onClose } = props;
  const copy = CONNECTIONS_COPY.connectSheet;
  const waiting = step.kind === "waiting" ? step : null;
  const name = waiting ? appName(waiting.app) : "";
  const connected = waiting?.checked === "connected";
  const words = CONNECTIONS_COPY.oauthClient;
  const clientOf = (app: string) => clients.data?.apps.find((entry) => entry.app === app.trim().toLowerCase());
  const canManage = clients.data?.canManage === true;
  const settingUp = step.kind === "client" ? clientOf(step.app) : undefined;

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
      <div data-testid="connect-app-sheet" data-step={waiting ? (connected ? "connected" : "waiting") : step.kind} className="contents">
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
        ) : !clients.data ? (
          <SheetSection title={copy.pick}>
            {clients.error ? (
              <ErrorState
                sentence={clients.error.text}
                onRetry={clients.retry}
                retrying={clients.retrying}
                {...(clients.error.details ? { details: clients.error.details } : {})}
              />
            ) : (
              <Loading label={words.loading}>
                <Skeleton shape="row-two-line" className="w-full" />
              </Loading>
            )}
          </SheetSection>
        ) : step.kind === "client" && settingUp ? (
          <OAuthClientForm
            key={step.app}
            orgId={orgId}
            name={appName(step.app)}
            client={settingUp}
            canManage={canManage}
            starting={starting === step.app}
            onBack={() => onStep({ kind: "pick" })}
            onSaved={() => (step.resume ? onPick(step.app, step.resume.ref) : onStep({ kind: "pick" }))}
            onDeleted={() => onStep({ kind: "pick" })}
            onSaveKey={() => onSaveKey(step.app)}
          />
        ) : (
          <SheetSection title={copy.pick}>
            {apps.length === 0 ? (
              <p className="type-body text-text-secondary">{copy.none}</p>
            ) : (
              <ul className="flex min-w-0 flex-col divide-y divide-border-1 rounded-md elev-sunk">
                {apps.map((app) => (
                  <li
                    key={app}
                    data-testid={`connect-app-row-${app}`}
                    className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2"
                  >
                    <span className="flex min-w-0 flex-col">
                      <span className="truncate type-body text-text-primary">{appName(app)}</span>
                      {clientOf(app)?.configured ? null : <span className="type-caption text-text-secondary">{words.needed}</span>}
                    </span>
                    {clientOf(app)?.configured ? (
                      <span className="flex min-w-0 flex-wrap items-center gap-2">
                        {canManage ? (
                          <Button
                            size="dense"
                            variant="ghost"
                            data-testid={`connect-app-client-${app}`}
                            aria-label={`${words.change}: ${appName(app)}`}
                            onClick={() => onStep({ kind: "client", app, resume: null })}
                          >
                            {words.change}
                          </Button>
                        ) : null}
                        <Button
                          size="dense"
                          data-testid={`connect-app-${app}`}
                          icon={PlugsConnectedIcon}
                          loading={starting === app}
                          onClick={() => onPick(app)}
                        >
                          {copy.connectApp(appName(app))}
                        </Button>
                      </span>
                    ) : (
                      <Button
                        size="dense"
                        data-testid={`connect-app-client-${app}`}
                        aria-label={`${canManage ? words.setUp : words.howTo}: ${appName(app)}`}
                        onClick={() => onStep({ kind: "client", app, resume: null })}
                      >
                        {canManage ? words.setUp : words.howTo}
                      </Button>
                    )}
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
