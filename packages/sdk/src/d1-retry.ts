// Story 4.29 (issue #177): retry one D1 call when it failed with an error Cloudflare marks as temporary.
//
// The list is Cloudflare's own (the D1 "Debug D1" and "Retry queries" pages, read 2026-12-21). Not on it, so thrown at
// once: "D1 DB is overloaded" (not marked retryable; a retry adds load to a full queue), "storage operation exceeded
// timeout which caused object to be reset" (a write may have committed), a client disconnect, CPU or memory resets,
// size and daily limits, and every SQL error.
const RETRYABLE_MESSAGES = [
  "network connection lost",
  "storage caused object to be reset",
  "reset because its code was updated",
  "cannot resolve d1 db due to transient issue on remote node",
  "replica disconnected from primary",
];

/** The hard ceiling: three attempts in all, about 300 ms of waiting. A caller may lower these, never raise them. */
const MAX_ATTEMPTS = 3;
const MAX_TOTAL_WAIT_MS = 300;
const BASE_DELAY_MS = 100;
/** How deep the `cause` chain is searched (better-auth wraps an adapter error in an APIError with it as the cause). */
const MAX_CAUSE_DEPTH = 5;

export interface D1RetryOptions {
  /** Attempts in all, the first included: 1 to 3 (default 3). A larger value is treated as 3. */
  attempts?: number;
  /** Most milliseconds to wait between attempts, summed: 0 to 300 (default 300). A larger value is treated as 300. */
  maxTotalWaitMs?: number;
}

function messageOf(error: unknown): string | undefined {
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null && typeof (error as { message?: unknown }).message === "string") {
    return (error as { message: string }).message;
  }
  return undefined;
}

/** True when the error, or an error in its `cause` chain, is one of Cloudflare's temporary D1 errors. */
export function isRetryableD1Error(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH && current !== undefined && current !== null; depth++) {
    const message = messageOf(current)?.toLowerCase();
    if (message && RETRYABLE_MESSAGES.some((m) => message.includes(m))) return true;
    current = typeof current === "object" ? (current as { cause?: unknown }).cause : undefined;
  }
  return false;
}

const clamp = (value: number | undefined, max: number, min: number): number =>
  value === undefined || !Number.isFinite(value) ? max : Math.min(max, Math.max(min, Math.floor(value)));

/**
 * Runs `call` and, when it fails with a temporary D1 error, runs it again: at most 3 attempts in all, with exponential
 * backoff and jitter, waiting at most about 300 ms in total. Any other error is thrown at once, the same object; after
 * the last attempt the last error is thrown unchanged. It logs nothing, so no SQL, bound value or row reaches a log.
 *
 * Safe for a read, or for a write that is a no-op when replayed: a plain INSERT of a unique idempotency key in the same
 * `db.batch` (not ON CONFLICT DO NOTHING), so a replay of a batch that did commit fails as a whole. That replay throws a
 * UNIQUE constraint error, which is not retried: the caller must read it as "already done". A `db.batch` alone is
 * atomic, not idempotent: a relative UPDATE (`balance = balance - ?`) replayed after a lost response applies twice. Do
 * not wrap such writes.
 *
 * D1 already retries read-only queries up to two more times itself; this covers what is left, such as a lookup made
 * through a library that turns any error into "not found".
 */
export async function withD1Retry<T>(call: () => Promise<T>, options: D1RetryOptions = {}): Promise<T> {
  const attempts = clamp(options.attempts, MAX_ATTEMPTS, 1);
  let budgetMs = clamp(options.maxTotalWaitMs, MAX_TOTAL_WAIT_MS, 0);
  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      if (attempt >= attempts || !isRetryableD1Error(error)) throw error;
      // Half the step fixed, half random: 50-100 ms, then 100-200 ms; never more than the budget left.
      const step = BASE_DELAY_MS * 2 ** (attempt - 1);
      const delay = Math.min(budgetMs, Math.round(step / 2 + Math.random() * (step / 2)));
      budgetMs -= delay;
      if (delay > 0) await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
  }
}
