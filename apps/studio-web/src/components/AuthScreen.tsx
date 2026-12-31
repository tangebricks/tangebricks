import { GithubLogoIcon } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { fetchAuthMe, fetchSignInMethods, fetchStudioOrgs, fetchStudioProjects, signInWithEmail, signUpWithEmail, startSignUp } from "../api.ts";
import type { SignInMethods } from "../api.ts";
import { AUTH_COPY, SIGN_UP_COPY } from "../copy/auth.ts";
import { TERMS_COPY } from "../copy/terms.ts";
import { BotCheck } from "./bot-check.tsx";
import { BrandMark } from "./brand-mark.tsx";
import { TermsBox, TermsLinks } from "./terms.tsx";
import { nothingLeft } from "../session.ts";
import { useStudioStore } from "../store.ts";
import { Button } from "../ui/button.tsx";
import { Callout } from "../ui/callout.tsx";
import { Field } from "../ui/field.tsx";
import { Input } from "../ui/input.tsx";
import { FOCUS_RING, HOVER_MOTION, cn } from "../ui/lib/utils.ts";

// The sign-in and sign-up screen (story 12.15, DESIGN.md): the page is surface-0 black, the form an e1 panel holding sunk
// wells, a sunk segmented control between the two modes, and the one platinum action. GitHub is a secondary action
// under a hairline. The test ids, the requests and the error handling are the ones the screen always had.

type Mode = "signin" | "signup";

const MODE_BUTTON = cn(
  "flex h-control-height-dense min-w-0 flex-1 items-center justify-center rounded px-3 type-label whitespace-nowrap text-text-secondary hover:text-text-primary",
  "aria-pressed:raised aria-pressed:text-text-primary aria-pressed:ring-1 aria-pressed:ring-border-2",
  HOVER_MOTION,
  FOCUS_RING,
);

/** What GitHub or the server answered when the person did not want the sign-in after all. */
const CANCELLED = ["access_denied", "user_cancelled_authorize"];

/** Refusals of a sign-in with GitHub that say nothing about an account: this Studio's own settings. */
const GITHUB_NOTES: Record<string, string> = {
  ON_THE_WAITING_LIST: SIGN_UP_COPY.waiting,
  SIGN_UPS_STOPPED: SIGN_UP_COPY.stopped,
  ADDRESS_NOT_ACCEPTED: SIGN_UP_COPY.addressRefused,
  ACCOUNT_SUSPENDED: SIGN_UP_COPY.suspended,
  TERMS_NOT_SET_UP: SIGN_UP_COPY.termsNotSetUp,
};

interface AuthScreenProps {
  /** Starts the sign-in with GitHub and leaves for its page. Without it the button is not shown. */
  onGitHub?: () => Promise<void>;
  /** Why a sign-in with GitHub came back without a session. */
  providerError?: string;
}

export function AuthScreen({ onGitHub, providerError }: AuthScreenProps) {
  const [mode, setMode] = useState<Mode>("signin");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [githubError, setGithubError] = useState<string | null>(
    providerError ? (CANCELLED.includes(providerError) ? AUTH_COPY.githubCancelled : (GITHUB_NOTES[providerError] ?? AUTH_COPY.githubRefused)) : null,
  );
  const [methods, setMethods] = useState<SignInMethods>({ github: false });
  const [botToken, setBotToken] = useState<string | null>(null);
  const [botTry, setBotTry] = useState(0);
  const [code, setCode] = useState("");
  /** The version of the terms whose box was ticked. */
  const [accepted, setAccepted] = useState<string | null>(null);
  /** The address a code was asked for; the second step of a sign-up that needs one. */
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [startingGithub, setStartingGithub] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const setAuth = useStudioStore((s) => s.setAuth);
  const setProjects = useStudioStore((s) => s.setProjects);

  useEffect(() => {
    let left = false;
    void fetchSignInMethods().then((answer) => {
      if (!left) setMethods(answer);
    });
    return () => {
      left = true;
    };
  }, []);

  const signingUp = mode === "signup";
  /** The first step of such a sign-up: only the address. */
  const asking = signingUp && methods.signUp !== undefined && sentTo === null;
  /** Asked in the step that makes the account. */
  const terms = signingUp && !asking ? methods.terms : undefined;
  const checkingBot = signingUp && methods.botCheck !== undefined && sentTo === null;

  const handleGithub = async () => {
    if (startingGithub || !onGitHub) return;
    setError(null);
    setGithubError(null);
    setStartingGithub(true);
    try {
      await onGitHub();
    } catch (err) {
      setGithubError(err instanceof Error ? err.message : AUTH_COPY.fallbackError);
    } finally {
      // Also when the browser leaves: the Back button can bring this page back as it was.
      setStartingGithub(false);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    // The loading button stays enabled (it keeps its look and focus), so Enter in a field could submit again.
    if (submitting) return;
    if (checkingBot && !botToken) {
      setError(SIGN_UP_COPY.botWait);
      return;
    }
    if (terms && accepted !== terms.version) {
      setError(TERMS_COPY.tick);
      return;
    }
    setError(null);
    setGithubError(null);
    setSubmitting(true);
    try {
      if (asking) {
        await startSignUp(email, botToken);
        setSentTo(email);
        return;
      }
      const result =
        mode === "signin"
          ? await signInWithEmail({ email, password })
          : await signUpWithEmail(
              { name: name || email.split("@")[0] || "Builder", email: sentTo ?? email, password },
              { code, botToken, terms: terms?.version },
            );
      // Says also whether the address has to be confirmed, and what is suspended (story 16.7).
      const answer = await fetchAuthMe();
      const me = answer.status === "signed-in" ? answer : null;
      if (me && nothingLeft(me.user, me.orgs)) {
        setAuth(me.user, [], null);
        return;
      }
      const orgs = me?.orgs.length ? me.orgs : await fetchStudioOrgs();
      const projects = await fetchStudioProjects();
      setAuth(me?.user ?? result.user, orgs, orgs[0]?.id ?? null);
      setProjects(projects, projects[0]?.project ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : AUTH_COPY.fallbackError);
      // The terms may be new since this page was opened: then the box is there again, not ticked.
      if (signingUp) void fetchSignInMethods().then((answer) => (answer.terms ? setMethods(answer) : undefined));
    } finally {
      setSubmitting(false);
      // A pass of the bot check works once.
      setBotTry((n) => n + 1);
    }
  };

  const choose = (next: Mode) => {
    setMode(next);
    setSentTo(null);
    setCode("");
    setAccepted(null);
    setError(null);
    setGithubError(null);
  };

  return (
    <main data-testid="auth-screen" className="flex min-h-screen items-center justify-center bg-surface-0 px-4 py-10 text-text-primary">
      <div className="flex w-full max-w-sm min-w-0 flex-col gap-6">
        <div className="flex flex-col gap-3">
          <span className="flex items-center gap-2">
            <BrandMark data-testid="auth-brand-mark" className="size-6 shrink-0" />
            <span className="type-label text-text-primary">{AUTH_COPY.brand}</span>
          </span>
          <div className="flex flex-col gap-1">
            <h1 className="type-h1 text-balance text-text-primary">
              {mode === "signin" ? AUTH_COPY.signInHeading : sentTo ? SIGN_UP_COPY.sentHeading : AUTH_COPY.signUpHeading}
            </h1>
            <p role={sentTo ? "status" : undefined} data-testid="auth-lead" className="type-body wrap-anywhere text-text-secondary">
              {leadOf(methods.signUp, asking, sentTo)}
            </p>
          </div>
        </div>

        <div className="flex flex-col gap-5 rounded-md p-5 elev-1">
          <div role="group" aria-label={AUTH_COPY.modeLabel} className="flex min-w-0 gap-0.5 rounded elev-sunk p-0.5">
            <button type="button" data-testid="auth-tab-signin" aria-pressed={mode === "signin"} onClick={() => choose("signin")} className={MODE_BUTTON}>
              {AUTH_COPY.signInTab}
            </button>
            <button type="button" data-testid="auth-tab-signup" aria-pressed={mode === "signup"} onClick={() => choose("signup")} className={MODE_BUTTON}>
              {AUTH_COPY.signUpTab}
            </button>
          </div>

          {error || githubError ? (
            <div role="alert" data-testid="auth-error">
              <Callout
                variant="danger"
                title={
                  githubError
                    ? providerError === "ON_THE_WAITING_LIST"
                      ? SIGN_UP_COPY.waitingTitle
                      : AUTH_COPY.githubFailed
                    : mode === "signin"
                      ? AUTH_COPY.signInFailed
                      : AUTH_COPY.signUpFailed
                }
              >
                {githubError ?? error}
              </Callout>
            </div>
          ) : null}

          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            {sentTo ? (
              <Field label={SIGN_UP_COPY.code} id="auth-code">
                <Input
                  data-testid="auth-code-input"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  required
                />
              </Field>
            ) : null}
            {signingUp && !asking ? (
              <Field label={AUTH_COPY.name} id="auth-name">
                <Input
                  data-testid="auth-name-input"
                  autoComplete="name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={AUTH_COPY.namePlaceholder}
                  required
                />
              </Field>
            ) : null}
            {sentTo ? null : (
              <Field label={AUTH_COPY.email} id="auth-email">
                <Input
                  data-testid="auth-email-input"
                  type="email"
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder={AUTH_COPY.emailPlaceholder}
                  required
                />
              </Field>
            )}
            {asking ? null : (
              <Field label={AUTH_COPY.password} id="auth-password" helper={signingUp ? AUTH_COPY.passwordHelper : undefined}>
                <Input
                  data-testid="auth-password-input"
                  type="password"
                  autoComplete={signingUp ? "new-password" : "current-password"}
                  minLength={sentTo ? 8 : undefined}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                />
              </Field>
            )}
            {checkingBot && methods.botCheck ? <BotCheck key={botTry} {...methods.botCheck} onToken={setBotToken} /> : null}
            {terms ? <TermsBox terms={terms} checked={accepted === terms.version} onChange={(checked) => setAccepted(checked ? terms.version : null)} /> : null}
            <Button type="submit" variant="primary" reasonPlacement="tooltip" loading={submitting} data-testid="auth-submit-button" className="w-full">
              {mode === "signin" ? AUTH_COPY.signInSubmit : asking ? SIGN_UP_COPY.startSubmit : AUTH_COPY.signUpSubmit}
            </Button>
            {sentTo ? (
              <Button type="button" variant="secondary" onClick={() => choose("signup")} data-testid="auth-other-address" className="w-full">
                {SIGN_UP_COPY.otherAddress}
              </Button>
            ) : null}
          </form>

          {methods.github && onGitHub ? (
            <>
              <div className="flex items-center gap-3" aria-hidden="true">
                <span className="h-px flex-1 bg-border-1" />
                <span className="type-caption text-text-muted">{AUTH_COPY.or}</span>
                <span className="h-px flex-1 bg-border-1" />
              </div>
              <Button
                variant="secondary"
                reasonPlacement="tooltip"
                icon={GithubLogoIcon}
                loading={startingGithub}
                onClick={() => void handleGithub()}
                data-testid="auth-github-button"
                className="w-full"
              >
                {AUTH_COPY.github}
              </Button>
              {methods.terms ? <p className="type-caption text-text-secondary">{TERMS_COPY.githubNote}</p> : null}
            </>
          ) : null}
          <TermsLinks terms={methods.terms} privacyUrl={methods.privacyUrl} />
        </div>
      </div>
    </main>
  );
}

function leadOf(signUp: SignInMethods["signUp"], asking: boolean, sentTo: string | null): string {
  if (sentTo) return signUp === "invite-only" ? SIGN_UP_COPY.sentInvite(sentTo) : SIGN_UP_COPY.sentCode(sentTo);
  if (asking) return signUp === "invite-only" ? SIGN_UP_COPY.inviteLead : SIGN_UP_COPY.codeLead;
  return AUTH_COPY.lead;
}
