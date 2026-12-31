// Calls to the app's API. The browser sends the session cookie; no token is ever kept here.
import { createClient } from "../../client/api.ts";
import type { ApiAnswer, ApiError } from "../../client/api.ts";

const ANSWER_WITHIN_MS = 20_000;

let workspaceId: string | undefined;
let userId: string | undefined;

/**
 * Whose page this is. Every later call says it, and the app refuses the call when somebody else is signed in by then: all
 * tabs of a browser share one session, and another tab can have signed in another person.
 */
export function onlyFor(id: string | undefined): void {
  userId = id;
}

/** The workspace of every later call. Forgotten when the page is loaded again. */
export function useWorkspace(id: string | undefined): void {
  workspaceId = id;
}

export const api = createClient({
  workspaceId: () => workspaceId,
  fetch: (url, init) => {
    const headers = new Headers(init.headers);
    if (userId) headers.set("x-expected-user", userId);
    return fetch(url, { ...init, headers, cache: "no-store", signal: init.signal ?? AbortSignal.timeout(ANSWER_WITHIN_MS) });
  },
});

const OTHER = "somebody-else";

/** Loads the page again, because somebody else is signed in now; what it showed was for another person. */
export function startAgain(): void {
  window.history.replaceState(OTHER, "");
  window.location.reload();
}

/** Whether the page was started again for that reason; true once. */
export function startedAgain(): boolean {
  if (window.history.state !== OTHER) return false;
  window.history.replaceState(null, "");
  return true;
}

/**
 * The answer of a call. When none came (no network, too slow) that is an answer too: the code is NO_ANSWER, and nobody
 * knows whether the app did what was asked. When somebody else is signed in now, the page starts again for them.
 */
export async function ask<T>(call: Promise<ApiAnswer<T>>): Promise<ApiAnswer<T>> {
  try {
    const answer = await call;
    if (answer.ok || answer.error.code !== "OTHER_USER") return answer;
    startAgain();
    return await new Promise<never>(() => {});
  } catch {
    return { ok: false, status: 0, error: { code: "NO_ANSWER", message: "", body: undefined }, headers: new Headers() };
  }
}

/** The session is over: signed out here or elsewhere, or expired. */
export const isSignedOut = (status: number, error: ApiError): boolean =>
  status === 401 && ["UNAUTHENTICATED", "UNAUTHORIZED", "INVALID_SESSION", "HTTP_401"].includes(error.code);

/**
 * What went wrong, for a person. `own` has the screen's words for codes it expects. The app's own message is written for
 * developers, so it is not shown.
 */
export function words(answer: { status: number; error: ApiError }, own: Record<string, string> = {}): string {
  const { status, error } = answer;
  const known = own[error.code];
  if (known) return known;
  if (error.code === "NO_ANSWER") return "No answer came. Check your connection, then try again.";
  if (status === 429) return "That was too many tries. Wait a few minutes, then try again.";
  if (status === 403) return "You may not do this.";
  if (status >= 500) return "Something went wrong on our side. Try again in a moment.";
  return "That did not work. Try again.";
}
