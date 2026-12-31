import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { askForNewPassword, setNewPassword } from "../api.ts";
import type { SignInMethods } from "../api.ts";
import { AUTH_COPY, SIGN_UP_COPY } from "../copy/auth.ts";
import { PASSWORD_COPY } from "../copy/password.ts";
import { Button } from "../ui/button.tsx";
import { Callout } from "../ui/callout.tsx";
import { Field } from "../ui/field.tsx";
import { Input } from "../ui/input.tsx";
import { AuthFrame } from "./auth-frame.tsx";
import { BotCheck } from "./bot-check.tsx";

const COPY = PASSWORD_COPY.forgot;

// Story 16.9: a new password for somebody who forgot theirs: their address, then the code from the email with the new
// password. The page says the same for every address; only the email says whether there is an account.
export function ForgotPassword({ methods, address, onDone }: { methods: SignInMethods; address: string; onDone: (email: string, changed: boolean) => void }) {
  const [email, setEmail] = useState(address);
  const [sentTo, setSentTo] = useState<string | null>(null);
  /** What the server called this request; the code works only with it. */
  const [request, setRequest] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [botToken, setBotToken] = useState<string | null>(null);
  const [botTry, setBotTry] = useState(0);
  const [error, setError] = useState<string | null>(null);
  /** Studio did not answer, so the password may be changed or not. */
  const [unclear, setUnclear] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => headingRef.current?.focus(), [sentTo]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    if (!sentTo && methods.botCheck && !botToken) return setError(SIGN_UP_COPY.botWait);
    setError(null);
    setUnclear(false);
    setSubmitting(true);
    try {
      if (sentTo) {
        const set = await setNewPassword({ email: sentTo, request, code, newPassword: password });
        if (set) onDone(sentTo, true);
        else setUnclear(true);
        return;
      }
      setRequest(await askForNewPassword(email, botToken));
      setSentTo(email.trim());
    } catch (err) {
      setError(err instanceof Error ? err.message : AUTH_COPY.fallbackError);
    } finally {
      setSubmitting(false);
      // A pass of the bot check works once.
      setBotTry((n) => n + 1);
      setBotToken(null);
    }
  };
  const again = () => {
    setSentTo(null);
    setCode("");
    setPassword("");
    setError(null);
    setUnclear(false);
  };
  const back = (
    <Button type="button" variant="secondary" onClick={() => onDone(sentTo ?? email, false)} data-testid="forgot-back" className="w-full">
      {COPY.back}
    </Button>
  );

  if (!methods.passwordReset)
    return (
      <AuthFrame heading={COPY.heading} headingRef={headingRef} lead={methods.unknown ? COPY.loading : COPY.ask(methods.contact ?? null)} announce={false}>
        {back}
      </AuthFrame>
    );
  return (
    <AuthFrame
      heading={sentTo ? SIGN_UP_COPY.sentHeading : COPY.heading}
      headingRef={headingRef}
      lead={sentTo ? COPY.sent(sentTo) : COPY.lead}
      announce={sentTo !== null}
    >
      {unclear ? (
        <div role="alert" data-testid="forgot-unclear">
          <Callout variant="danger" title={PASSWORD_COPY.change.unknownTitle}>
            {COPY.unknown}
          </Callout>
        </div>
      ) : null}
      {error ? (
        <div role="alert" data-testid="auth-error">
          <Callout variant="danger" title={sentTo ? COPY.notChanged : COPY.notSent}>
            {error}
          </Callout>
        </div>
      ) : null}
      <form onSubmit={submit} className="flex flex-col gap-4">
        {sentTo ? (
          <>
            {/* Password managers save the new password under this address. */}
            <input type="email" autoComplete="username" value={sentTo} readOnly hidden />
            <Field label={SIGN_UP_COPY.code} id="forgot-code">
              <Input
                data-testid="forgot-code"
                inputMode="numeric"
                autoComplete="one-time-code"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                required
              />
            </Field>
            <Field label={PASSWORD_COPY.newPassword} id="forgot-password" helper={AUTH_COPY.passwordHelper}>
              <Input
                data-testid="forgot-password"
                type="password"
                autoComplete="new-password"
                minLength={8}
                maxLength={128}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </Field>
            <p className="type-caption text-text-secondary">{COPY.effect}</p>
          </>
        ) : (
          <Field label={AUTH_COPY.email} id="forgot-email">
            <Input
              data-testid="forgot-email"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder={AUTH_COPY.emailPlaceholder}
              required
            />
          </Field>
        )}
        {!sentTo && methods.botCheck ? <BotCheck key={botTry} {...methods.botCheck} onToken={setBotToken} /> : null}
        <Button type="submit" variant="primary" reasonPlacement="tooltip" loading={submitting} data-testid="forgot-submit" className="w-full">
          {sentTo ? PASSWORD_COPY.submit : COPY.send}
        </Button>
        {sentTo ? (
          <Button type="button" variant="secondary" onClick={again} data-testid="forgot-again" className="w-full">
            {COPY.again}
          </Button>
        ) : null}
        {back}
      </form>
    </AuthFrame>
  );
}
