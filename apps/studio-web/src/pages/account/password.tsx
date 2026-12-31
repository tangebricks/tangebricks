import { useState } from "react";
import type { FormEvent } from "react";
import { changePassword } from "../../api.ts";
import { AUTH_COPY } from "../../copy/auth.ts";
import { describeError } from "../../copy/errors.ts";
import { PASSWORD_COPY } from "../../copy/password.ts";
import { releasePushOnSignOut } from "../../notifications/push-subscribe.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { Field } from "../../ui/field.tsx";
import { Input } from "../../ui/input.tsx";
import { OwnSection, Said } from "./frame.tsx";

const COPY = PASSWORD_COPY.change;
const WORDS: Record<string, string> = {
  INVALID_PASSWORD: COPY.wrong,
  PASSWORD_TOO_SHORT: COPY.length,
  PASSWORD_TOO_LONG: COPY.length,
  RATE_LIMITED: COPY.tooMany,
};

type Answer = { kind: "changed" } | { kind: "refused"; code: string } | { kind: "unknown" };

/** Story 16.9. Only for an account that has a password: the page asks the server first. */
export function ChangePasswordSection({ email }: { email: string }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [sending, setSending] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (sending) return;
    setSending(true);
    setAnswer(null);
    const answered = await changePassword({ currentPassword: current, newPassword: next });
    if (answered.kind === "changed") {
      setCurrent("");
      setNext("");
      // The server forgot this device too, so its switch must not say that notifications are on.
      void releasePushOnSignOut();
    }
    setAnswer(answered);
    setSending(false);
  };

  return (
    <OwnSection id="password" heading={COPY.heading}>
      <p className="type-body text-text-secondary">{COPY.lead}</p>
      <p className="type-body text-text-secondary">{COPY.tokens}</p>
      {answer ? (
        <Said on={answer} testId="password-answer">
          {answer.kind === "changed" ? (
            <Callout variant="info" title={PASSWORD_COPY.changedTitle}>
              {COPY.done}
            </Callout>
          ) : (
            <Callout variant="danger" title={answer.kind === "unknown" ? COPY.unknownTitle : COPY.failedTitle}>
              {answer.kind === "unknown" ? COPY.unknown : (WORDS[answer.code] ?? describeError({ code: answer.code }).text)}
            </Callout>
          )}
        </Said>
      ) : null}
      <form data-testid="password-form" className="flex min-w-0 flex-col gap-4" onSubmit={submit}>
        <input type="email" autoComplete="username" value={email} readOnly hidden />
        <Field label={COPY.current}>
          <Input
            data-testid="password-current"
            type="password"
            autoComplete="current-password"
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
            required
          />
        </Field>
        <Field label={PASSWORD_COPY.newPassword} helper={AUTH_COPY.passwordHelper}>
          <Input
            data-testid="password-new"
            type="password"
            autoComplete="new-password"
            minLength={8}
            maxLength={128}
            value={next}
            onChange={(e) => setNext(e.target.value)}
            required
          />
        </Field>
        <div className="flex min-w-0 justify-end">
          <Button type="submit" variant="secondary" loading={sending} data-testid="password-submit">
            {COPY.submit}
          </Button>
        </div>
      </form>
    </OwnSection>
  );
}
