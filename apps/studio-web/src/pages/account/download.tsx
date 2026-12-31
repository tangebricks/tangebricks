import { DownloadSimpleIcon } from "@phosphor-icons/react";
import { useRef, useState } from "react";
import type { ReactNode, Ref } from "react";
import { ACCOUNT_COPY } from "../../copy/account.ts";
import { describeError } from "../../copy/errors.ts";
import { exportPath } from "../../data/account.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { ExternalLink } from "../../ui/link.tsx";
import { OwnSection, Said } from "./frame.tsx";

// Story 16.8: the browser itself saves the file, so the page never holds it. The address opens in a hidden frame: an answer
// that is a file becomes a download and the frame stays as it is; a refusal is a small JSON text, which loads in the frame,
// and the page reads it and says it in words. Asking first with fetch would make the file twice and count it twice.

const COPY = ACCOUNT_COPY.download;
/** A click so soon after another is a double click, and a file counts against the hour's downloads. */
const PAUSE_MS = 4000;

/** The code of the refusal in the frame; null when it shows no answer of Studio (the browser's own error page). */
function refusalIn(frame: HTMLIFrameElement): string | null {
  try {
    const body = JSON.parse(frame.contentDocument?.body?.textContent ?? "") as { error?: { code?: string } };
    return body.error?.code ?? null;
  } catch {
    return null;
  }
}

export function DownloadSection({
  orgId,
  onSignInAgain,
  onConfirmEmail,
  headingRef,
}: {
  /** Null for the person's own file. */
  orgId: string | null;
  onSignInAgain: () => void;
  /** Set when the address must be confirmed first. */
  onConfirmEmail?: () => void;
  headingRef?: Ref<HTMLHeadingElement>;
}) {
  const words = orgId === null ? COPY.person : COPY.organization;
  const [src, setSrc] = useState<{ url: string; n: number } | null>(null);
  const [refused, setRefused] = useState<{ code: string | null; n: number } | null>(null);
  const [pause, setPause] = useState(false);
  const last = useRef(0);

  const start = () => {
    if (Date.now() - last.current < PAUSE_MS) return;
    last.current = Date.now();
    setRefused(null);
    setPause(true);
    setTimeout(() => setPause(false), PAUSE_MS);
    setSrc((now) => ({ url: exportPath(orgId), n: (now?.n ?? 0) + 1 }));
  };
  const loaded = (frame: HTMLIFrameElement) => {
    // Some browsers load an empty page into a new frame first.
    if (frame.contentDocument?.URL === "about:blank") return;
    last.current = 0;
    setPause(false);
    setRefused({ code: refusalIn(frame), n: src?.n ?? 0 });
    setSrc((now) => now && { ...now, url: "" });
  };

  const wait = pause && !refused;
  return (
    <OwnSection id="download" heading={words.heading} {...(headingRef ? { headingRef } : {})}>
      <p className="type-body text-text-secondary">{words.lead}</p>
      <p className="type-body text-text-secondary">
        {words.leaves} <ExternalLink href={COPY.exportDocs}>{COPY.docsLink}</ExternalLink>
      </p>
      <p className="type-body text-text-secondary">{COPY.complete}</p>
      {onConfirmEmail ? (
        <Callout variant="info" title={COPY.confirmFirst} action={{ label: COPY.confirmButton, onClick: onConfirmEmail }} />
      ) : (
        <div>
          <Button data-testid="download-start" icon={DownloadSimpleIcon} onClick={start} disabled={wait} disabledReason={wait ? COPY.starting : ""}>
            {words.button}
          </Button>
        </div>
      )}
      <p role="status" data-testid="download-status" className="type-body text-text-secondary empty:hidden">
        {src?.url && !refused ? COPY.started : ""}
      </p>
      {refused ? <Refused code={refused.code} n={refused.n} onSignInAgain={onSignInAgain} /> : null}
      {src?.url ? (
        <iframe key={src.n} src={src.url} hidden title={words.heading} data-testid="download-frame" onLoad={(event) => loaded(event.currentTarget)} />
      ) : null}
    </OwnSection>
  );
}

function Refused({ code, n, onSignInAgain }: { code: string | null; n: number; onSignInAgain: () => void }) {
  let what: ReactNode;
  if (code === "EXPORT_SIGN_IN_AGAIN" || code === "UNAUTHORIZED")
    what = (
      <Callout variant="info" title={COPY.signInTitle} action={{ label: COPY.signInButton, onClick: onSignInAgain }}>
        {COPY.signIn}
      </Callout>
    );
  else
    what = (
      <Callout variant="danger" title={COPY.failedTitle}>
        {code === null
          ? COPY.unreachable
          : code === "RATE_LIMITED"
            ? COPY.tooMany
            : code === "EMAIL_NOT_VERIFIED"
              ? COPY.confirmFirst
              : describeError({ code }).text}
      </Callout>
    );
  return (
    <Said on={n} testId="download-refused">
      {what}
    </Said>
  );
}
