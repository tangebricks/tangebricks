import type { MiddlewareHandler } from "hono";
import type { AuthAppEnv } from "./middleware.ts";

/**
 * Step-up (story 6.18 for passkeys; story 14.7 for the email change and account deletion): a sensitive change needs a
 * session signed in within this many seconds. An older session signs in again first, by any method the app offers (an
 * emailed code works for every user, passkey or not), and retries with the new session. Better Auth's own fresh-session
 * rule uses the whole session lifetime, so it would protect nothing.
 */
export const STEP_UP_SECONDS = 10 * 60;

/** What a step-up check decides on: the session that makes the request, and its user, as read from the database. */
export interface StepUpSubject {
  userId: string;
  sessionId: string;
  emailVerified: boolean;
  /** When this session signed in (the row's createdAt; a refresh of the session never moves it). */
  signedInAt: string | Date | undefined;
}

export interface StepUpRefusal {
  code: string;
  message: string;
}

/**
 * One condition of the step-up. `action` completes the sentence "<action> needs ...". A new factor (an authenticator app,
 * for example) is one more check in the lists the routes pass; the routes themselves do not change.
 */
export type StepUpCheck = (subject: StepUpSubject, action: string) => StepUpRefusal | null | Promise<StepUpRefusal | null>;

/** The session signed in within STEP_UP_SECONDS. A missing or unreadable time is refused. */
export const signedInRecently: StepUpCheck = (subject, action) => {
  const signedInAt = subject.signedInAt === undefined ? Number.NaN : new Date(subject.signedInAt).getTime();
  if (Number.isFinite(signedInAt) && Date.now() - signedInAt <= STEP_UP_SECONDS * 1000) return null;
  return {
    code: "SIGN_IN_AGAIN",
    message: `${action} needs a sign-in from the last ${STEP_UP_SECONDS / 60} minutes: sign in again with an emailed code, then retry`,
  };
};

/** The account's email is proven, so the change cannot outlive the mailbox owner's first code sign-in. */
export const emailProven: StepUpCheck = (subject, action) =>
  subject.emailVerified ? null : { code: "EMAIL_NOT_VERIFIED", message: `${action} needs an account with a proven email: sign in with an emailed code first` };

/** The first refusal among `checks`, in order, or null when the subject passes them all. */
export async function stepUpRefusal(subject: StepUpSubject, action: string, checks: readonly StepUpCheck[]): Promise<StepUpRefusal | null> {
  for (const check of checks) {
    const refusal = await check(subject, action);
    if (refusal) return refusal;
  }
  return null;
}

/** Route guard, after `requireAuth`: 403 with the refusal's code unless the caller's session passes every check. */
export function requireStepUp(action: string, checks: readonly StepUpCheck[]): MiddlewareHandler<AuthAppEnv> {
  return async (c, next) => {
    const session = c.get("authSession");
    if (!session) return c.json({ error: { code: "UNAUTHENTICATED", message: "unauthenticated" } }, 401);
    const refusal = await stepUpRefusal(
      { userId: session.userId, sessionId: session.id, emailVerified: session.emailVerified === true, signedInAt: session.signedInAt },
      action,
      checks,
    );
    if (refusal) return c.json({ error: refusal }, 403);
    await next();
  };
}
