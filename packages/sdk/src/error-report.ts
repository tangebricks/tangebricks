/**
 * Story 14.14: an optional hook that hears about unhandled request errors, for Sentry or a similar service.
 *
 * Set with `requestIds({ reportError })`; without it nothing here runs. The hook is called for an error that a route or
 * middleware threw and that ended in a 5xx (a thrown non-Error counts). It is not called for a 4xx, for a 5xx the app
 * answered without throwing, or for queue, cron and workflow failures, which are not requests.
 *
 * What it gets is built from an allow list, field by field, and is narrower than the log line: never the error, its
 * message or its stack (they routinely quote input, SQL values and upstream answers, and no pattern catches every name
 * or address), never the URL, a body, or a header other than a well-formed `x-request-id`.
 *
 * It cannot touch the response: it starts in a later task, gets neither the context nor the response, runs under
 * `waitUntil`, and is given up on after REPORT_TIME_LIMIT_MS. A failed report writes one line without the hook's error.
 */
import type { Context } from "hono";

/** How long a report may take before its signal is aborted and the request's `waitUntil` lets go of it. */
export const REPORT_TIME_LIMIT_MS = 5_000;

/** Everything the hook is told about the failure. */
export interface RequestErrorReport {
  /** The ID in the failure's log line, and in the response's `x-request-id` (a thrown non-Error has no response). */
  requestId: string;
  /** A standard HTTP method, or `OTHER`. */
  method: string;
  /** The matched route's pattern (`/api/workspaces/:id`), never the path that was asked for; `unknown` when none. */
  route: string;
  /** 500 to 599. */
  status: number;
  /** The error's name when it reads like a class name (`TypeError`, `StripeException`), otherwise `Error`. */
  errorName: string;
  /** The id of the workspace the request was checked for, when it got that far. */
  workspaceId?: string;
}

export interface ReportErrorContext {
  /** The Worker's own bindings and secrets, to read the service's address or key from. Never send it on. */
  env: Record<string, unknown>;
  /** Aborted at the time limit; pass it to `fetch`. */
  signal: AbortSignal;
}

export type ReportError = (report: RequestErrorReport, context: ReportErrorContext) => unknown;

const METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
/** Stricter than the log line's: `name` can be assigned at run time, so a key, an address or a long number is refused. */
const CLASS_NAME = /^(?!.*\d{4})[A-Z][A-Za-z0-9]{0,58}(?:Error|Exception)$/;

/** The requests being answered, by context: each promise resolves when that request's middleware is done. */
const ANSWERING = new WeakMap<object, Promise<void>>();
/** The context whose handler sent this request into the app itself (an app MCP tool call). */
const SENT_BY = new WeakMap<Request, object>();

/** Marks a request as being answered; the returned function marks its end. */
export function trackAnswer(c: object): () => void {
  let end: () => void = () => undefined;
  ANSWERING.set(c, new Promise<void>((resolve) => (end = resolve)));
  return end;
}

/** Notes that `inner` is part of answering `outer`, so a report about it waits until the outer response is ready. */
export function noteInnerRequest(inner: Request, outer: object): void {
  SENT_BY.set(inner, outer);
}

/** What the failure line already established, all of it checked there. */
export interface FailureFacts {
  requestId: string;
  method: string;
  route: string;
  status: number;
  workspaceId?: string;
}

/** Hands one unhandled error to the hook, after the response. Never throws and never has to be awaited. */
export function reportRequestError(c: Context, request: Request, hook: ReportError, facts: FailureFacts, thrown: unknown): void {
  if (facts.status < 500) return;
  try {
    const report: RequestErrorReport = {
      requestId: facts.requestId,
      method: METHODS.has(facts.method) ? facts.method : "OTHER",
      route: facts.route,
      status: facts.status,
      errorName: errorName(thrown),
      ...(facts.workspaceId === undefined ? {} : { workspaceId: facts.workspaceId }),
    };
    const outer = SENT_BY.get(request);
    const answered = outer === undefined ? undefined : ANSWERING.get(outer);
    const work = runHook(hook, report, (c.env ?? {}) as Record<string, unknown>, answered);
    try {
      c.executionCtx.waitUntil(work);
    } catch {
      // app.request() in a test has no ExecutionContext; the report still runs.
    }
  } catch {
    // Reporting must never replace the app's answer.
  }
}

function errorName(thrown: unknown): string {
  try {
    const name = thrown instanceof Error ? thrown.name : undefined;
    return typeof name === "string" && CLASS_NAME.test(name) ? name : "Error";
  } catch {
    return "Error";
  }
}

/** Always resolves, at the latest at the time limit (counted from when the hook starts). */
async function runHook(hook: ReportError, report: RequestErrorReport, env: Record<string, unknown>, answered?: Promise<void>): Promise<void> {
  await answered;
  // A task of its own, so the response is on its way before any of the hook's code runs.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  const { requestId } = report;
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), REPORT_TIME_LIMIT_MS);
  });
  // The hook's own error is not printed: it could quote the service's key.
  const call = (async () => hook(report, { env, signal: abort.signal }))().then(
    () => "sent" as const,
    () => "failed" as const,
  );
  const outcome = await Promise.race([call, limit]);
  clearTimeout(timer);
  if (outcome === "sent") return;
  if (outcome === "timeout") abort.abort();
  console.log(JSON.stringify({ level: "warn", event: "error_report_failed", requestId, reason: outcome }));
}
