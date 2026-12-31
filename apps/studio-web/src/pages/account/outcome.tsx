import type { DeletionAnswer } from "../../data/account.ts";
import { ACCOUNT_COPY } from "../../copy/account.ts";
import { Callout } from "../../ui/callout.tsx";
import { Button } from "../../ui/button.tsx";
import { ExternalLink } from "../../ui/link.tsx";
import { Lines, Said } from "./frame.tsx";

const COPY = ACCOUNT_COPY.remove;

/** What keeps running, and which sign-ins Cloudflare did not confirm: after either deletion. */
export function LeftAtCloudflare({ answer }: { answer: DeletionAnswer }) {
  const kept = answer.environmentsKept;
  const notConfirmed = answer.cloudflareNotConfirmed ?? 0;
  return (
    <>
      <p className="type-body text-text-secondary">{COPY.runs}</p>
      {kept === undefined ? (
        <p className="type-body text-text-secondary">{COPY.environmentsLost}</p>
      ) : kept.length > 0 ? (
        <div data-testid="kept-environments">
          <Lines title={COPY.environments} lines={kept.map((env) => COPY.environment(env.project, env.envName, env.accountName))} />
        </div>
      ) : null}
      {answer.previewsMayAnswer ? <p className="type-body text-text-secondary">{COPY.previews(answer.previewsMayAnswer)}</p> : null}
      {notConfirmed > 0 ? (
        <div data-testid="not-confirmed">
          <Callout variant="warn" title={COPY.notConfirmedTitle}>
            {COPY.notConfirmed(notConfirmed)} <ExternalLink href={COPY.notConfirmedUrl}>{COPY.notConfirmedLink}</ExternalLink>
          </Callout>
        </div>
      ) : null}
    </>
  );
}

/** Studio did not answer: it is still there, or nobody knows. */
export function NotDone({ on, unknown, onCheck, checking }: { on: unknown; unknown: boolean; onCheck: () => void; checking: boolean }) {
  return (
    <Said on={on} testId="delete-not-done">
      <Callout variant={unknown ? "warn" : "danger"} title={unknown ? COPY.unknownTitle : COPY.failedTitle}>
        {unknown ? COPY.unknown : COPY.notDone}
      </Callout>
      {unknown ? (
        <Button data-testid="delete-check-again" className="mt-3" loading={checking} onClick={onCheck}>
          {COPY.checkAgain}
        </Button>
      ) : null}
    </Said>
  );
}
