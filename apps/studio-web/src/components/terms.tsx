import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { acceptTerms } from "../api.ts";
import { AUTH_COPY } from "../copy/auth.ts";
import { TERMS_COPY } from "../copy/terms.ts";
import { OpenAccount } from "./open-account.tsx";
import { useSignOut } from "../pages/_shared/use-sign-out.ts";
import { useStudioStore } from "../store.ts";
import type { StudioTerms } from "../types.ts";
import { Button } from "../ui/button.tsx";
import { Callout } from "../ui/callout.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import { ExternalLink } from "../ui/link.tsx";
import { Toaster, toast } from "../ui/toast.tsx";

/** The addresses the operators of this Studio gave. Nothing where they gave none. */
export function TermsLinks({ terms, privacyUrl }: { terms?: StudioTerms; privacyUrl?: string }) {
  if (!terms && !privacyUrl) return null;
  return (
    <p data-testid="terms-links" className="flex flex-wrap gap-x-4 gap-y-1 type-label">
      {terms ? <ExternalLink href={terms.url}>{TERMS_COPY.terms}</ExternalLink> : null}
      {privacyUrl ? <ExternalLink href={privacyUrl}>{TERMS_COPY.privacy}</ExternalLink> : null}
    </p>
  );
}

/** Never ticked beforehand. */
export function TermsBox({ terms, checked, onChange }: { terms: StudioTerms; checked: boolean; onChange: (checked: boolean) => void }) {
  return <Checkbox label={TERMS_COPY.box(terms.leastAge)} checked={checked} onCheckedChange={onChange} testId="terms-box" />;
}

/**
 * Story 16.9: in place of Studio for somebody who has not accepted the terms as they are now. The server refuses their changes
 * until then; this is where they accept, or go on and only look.
 */
export function AcceptTerms() {
  const signOut = useSignOut();
  const user = useStudioStore((s) => s.user);
  const [ticked, setTicked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  const terms = user?.acceptTerms;
  if (!user || !terms) return null;

  /** Not for somebody who signed out while the answer was under way. */
  const goOn = () => useStudioStore.setState((s) => (s.user?.id === user.id ? { user: { ...s.user, acceptTerms: undefined } } : {}));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!ticked) {
      setError(TERMS_COPY.tick);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await acceptTerms(terms.version);
      goOn();
    } catch (err) {
      setError(err instanceof Error ? err.message : AUTH_COPY.fallbackError);
    } finally {
      setBusy(false);
    }
  };
  const look = () => {
    goOn();
    toast(TERMS_COPY.looking, { description: TERMS_COPY.lookingMore });
  };

  return (
    <main className="flex min-h-screen items-center justify-center bg-surface-0 px-4 py-10" data-testid="accept-terms">
      <form
        aria-labelledby="accept-terms-title"
        onSubmit={(e) => void submit(e)}
        noValidate
        className="flex w-full max-w-sm flex-col gap-4 rounded-md p-5 elev-1"
      >
        <h1 id="accept-terms-title" ref={heading} tabIndex={-1} className="type-h2 text-text-primary outline-hidden">
          {TERMS_COPY.heading}
        </h1>
        <p className="type-body text-text-secondary">{TERMS_COPY.lead}</p>
        <TermsLinks terms={terms} privacyUrl={terms.privacyUrl} />
        {error ? (
          <div role="alert">
            <Callout variant="danger" title={TERMS_COPY.failed}>
              {error}
            </Callout>
          </div>
        ) : null}
        <TermsBox terms={terms} checked={ticked} onChange={setTicked} />
        <Button type="submit" variant="primary" loading={busy}>
          {TERMS_COPY.submit}
        </Button>
        <p className="type-body text-text-secondary">{TERMS_COPY.without}</p>
        <Button type="button" variant="secondary" onClick={look}>
          {TERMS_COPY.look}
        </Button>
        <Button type="button" variant="secondary" onClick={signOut}>
          {TERMS_COPY.signOut}
        </Button>
        <OpenAccount />
      </form>
      <Toaster />
    </main>
  );
}
