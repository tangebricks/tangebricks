import { describeError } from "../copy/errors.ts";
import { toast } from "../ui/toast.tsx";

// Story 13.6 (audit P1-19): the toast for an action that failed. It stays until dismissed (every error toast does) and
// offers Retry when trying again can help: a network failure, a 5xx, a timeout or a rate limit, or an error that carries
// no status. A refusal the server will repeat (a 4xx: no access, a conflict, a bad name) gets no Retry; its copy says
// what to do instead. A 401 is the session's business: session-expiry.ts sends the person to sign in.

/** Whether trying the same action again can succeed. */
export function canRetry(error: unknown): boolean {
  const status = typeof error === "object" && error !== null ? (error as { status?: unknown }).status : undefined;
  if (typeof status !== "number") return true;
  if (status === 408 || status === 429) return true;
  return status < 400 || status >= 500;
}

export interface FailureToastOptions {
  /** Tries the action again; offered only when `canRetry(error)`. */
  retry?: () => void;
  /** The toast's first line; the error's copy then becomes the second. Without it, the error's copy is the message. */
  message?: string;
}

/** Shows a failed action's toast: the error's copy, Retry when it can help; stays until dismissed. */
export function failureToast(error: unknown, { retry, message }: FailureToastOptions = {}): string | number {
  const text = describeError(error).text;
  return toast(message ?? text, {
    tone: "error",
    ...(message ? { description: text } : {}),
    ...(retry && canRetry(error) ? { retry } : {}),
  });
}
