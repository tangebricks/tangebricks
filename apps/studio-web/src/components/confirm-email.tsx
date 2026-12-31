import { useState } from "react";
import type { FormEvent } from "react";
import { confirmEmail, sendConfirmCode } from "../api.ts";
import { ACCOUNT_COPY } from "../copy/account.ts";
import { AUTH_COPY, SIGN_UP_COPY } from "../copy/auth.ts";
import { useSignOut } from "../pages/_shared/use-sign-out.ts";
import { useStudioStore } from "../store.ts";
import { Button } from "../ui/button.tsx";
import { Callout } from "../ui/callout.tsx";
import { Field } from "../ui/field.tsx";
import { Input } from "../ui/input.tsx";
import { Link } from "../ui/link.tsx";
import { Toaster } from "../ui/toast.tsx";

/**
 * Story 16.7: in place of Studio for an account whose address is not confirmed yet, in a Studio that asks for that. The server
 * refuses every change until then; this is only where the person does it.
 */
export function ConfirmEmail() {
  const signOut = useSignOut();
  const user = useStudioStore((s) => s.user);
  const [sent, setSent] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!user?.confirmEmail) return null;

  const run = async (step: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await step();
    } catch (err) {
      setError(err instanceof Error ? err.message : AUTH_COPY.fallbackError);
    } finally {
      setBusy(false);
    }
  };
  const confirmed = () => useStudioStore.setState({ user: { ...user, confirmEmail: false } });
  const send = () =>
    run(async () => {
      if (await sendConfirmCode()) setSent(true);
      else confirmed();
    });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await confirmEmail(code);
      confirmed();
    });
  };

  return (
    <main className="flex min-h-screen items-center justify-center bg-surface-0 px-4 py-10" data-testid="confirm-email">
      <form aria-labelledby="confirm-email-title" onSubmit={submit} className="flex w-full max-w-sm flex-col gap-4 rounded-md p-5 elev-1">
        <h1 id="confirm-email-title" className="type-h2 text-text-primary">
          {SIGN_UP_COPY.confirmHeading}
        </h1>
        <p className="type-body wrap-anywhere text-text-secondary">{sent ? SIGN_UP_COPY.confirmSent(user.email) : SIGN_UP_COPY.confirmLead(user.email)}</p>
        {error ? (
          <div role="alert">
            <Callout variant="danger" title={SIGN_UP_COPY.confirmFailed}>
              {error}
            </Callout>
          </div>
        ) : null}
        {sent ? (
          <>
            <Field label={SIGN_UP_COPY.code} id="confirm-code">
              <Input inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} required />
            </Field>
            <Button type="submit" variant="primary" loading={busy}>
              {SIGN_UP_COPY.confirmSubmit}
            </Button>
          </>
        ) : null}
        <Button type="button" variant={sent ? "secondary" : "primary"} loading={busy && !sent} onClick={() => void send()}>
          {sent ? SIGN_UP_COPY.newCode : SIGN_UP_COPY.sendCode}
        </Button>
        <Button type="button" variant="secondary" onClick={signOut}>
          {SIGN_UP_COPY.signOut}
        </Button>
        <Link to="/account">{ACCOUNT_COPY.openAccount}</Link>
      </form>
      <Toaster />
    </main>
  );
}
