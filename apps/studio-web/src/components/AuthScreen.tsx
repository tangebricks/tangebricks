import { GithubLogoIcon } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { fetchGitHubSignInOffered, fetchStudioOrgs, fetchStudioProjects, signInWithEmail, signUpWithEmail } from "../api.ts";
import { AUTH_COPY } from "../copy/auth.ts";
import { BrandMark } from "./brand-mark.tsx";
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
    providerError ? (CANCELLED.includes(providerError) ? AUTH_COPY.githubCancelled : AUTH_COPY.githubRefused) : null,
  );
  const [githubOffered, setGithubOffered] = useState(false);
  const [startingGithub, setStartingGithub] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const setAuth = useStudioStore((s) => s.setAuth);
  const setProjects = useStudioStore((s) => s.setProjects);

  useEffect(() => {
    let left = false;
    void fetchGitHubSignInOffered().then((offered) => {
      if (!left) setGithubOffered(offered);
    });
    return () => {
      left = true;
    };
  }, []);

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
    setError(null);
    setGithubError(null);
    setSubmitting(true);
    try {
      const result =
        mode === "signin"
          ? await signInWithEmail({ email, password })
          : await signUpWithEmail({ name: name || email.split("@")[0] || "Builder", email, password });

      const orgs = await fetchStudioOrgs();
      const projects = await fetchStudioProjects();
      setAuth(result.user, orgs, orgs[0]?.id ?? null);
      setProjects(projects, projects[0]?.project ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : AUTH_COPY.fallbackError);
    } finally {
      setSubmitting(false);
    }
  };

  const choose = (next: Mode) => {
    setMode(next);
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
            <h1 className="type-h1 text-balance text-text-primary">{mode === "signin" ? AUTH_COPY.signInHeading : AUTH_COPY.signUpHeading}</h1>
            <p className="type-body text-text-secondary">{AUTH_COPY.lead}</p>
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
              <Callout variant="danger" title={githubError ? AUTH_COPY.githubFailed : mode === "signin" ? AUTH_COPY.signInFailed : AUTH_COPY.signUpFailed}>
                {githubError ?? error}
              </Callout>
            </div>
          ) : null}

          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            {mode === "signup" ? (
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
            <Field label={AUTH_COPY.password} id="auth-password" helper={mode === "signup" ? AUTH_COPY.passwordHelper : undefined}>
              <Input
                data-testid="auth-password-input"
                type="password"
                autoComplete={mode === "signin" ? "current-password" : "new-password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </Field>
            <Button type="submit" variant="primary" reasonPlacement="tooltip" loading={submitting} data-testid="auth-submit-button" className="w-full">
              {mode === "signin" ? AUTH_COPY.signInSubmit : AUTH_COPY.signUpSubmit}
            </Button>
          </form>

          {githubOffered && onGitHub ? (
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
            </>
          ) : null}
        </div>
      </div>
    </main>
  );
}
