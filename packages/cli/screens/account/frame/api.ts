// Calls to the app's API. The browser sends the session cookie; no token is ever kept here.
import { createClient } from "../../client/api.ts";
import type { ApiAnswer, ApiError } from "../../client/api.ts";

const ANSWER_WITHIN_MS = 20_000;

let workspaceId: string | undefined;

/** The workspace of every later call. Forgotten when the page is loaded again. */
export function useWorkspace(id: string | undefined): void {
  workspaceId = id;
}

export const api = createClient({
  workspaceId: () => workspaceId,
  fetch: (url, init) => fetch(url, { ...init, cache: "no-store", signal: init.signal ?? AbortSignal.timeout(ANSWER_WITHIN_MS) }),
});

/** The answer of a call. When none came (no network, too slow) that is an answer too: the code is NO_ANSWER. */
export async function ask<T>(call: Promise<ApiAnswer<T>>): Promise<ApiAnswer<T>> {
  try {
    return await call;
  } catch {
    return { ok: false, status: 0, error: { code: "NO_ANSWER", message: "", body: undefined }, headers: new Headers() };
  }
}

/** The session is over: signed out here or elsewhere, or expired. */
export const isSignedOut = (status: number, error: ApiError): boolean =>
  status === 401 && ["UNAUTHENTICATED", "INVALID_SESSION", "HTTP_401"].includes(error.code);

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
