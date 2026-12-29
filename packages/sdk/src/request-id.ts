/**
 * Story 4.28: request IDs and one structured log line per failed request.
 *
 * `requestIds()` gives every request an ID: a well-formed inbound `x-request-id` (8-128 characters of letters, digits,
 * `.`, `_`, `:` or `-`) is reused, anything else is replaced by `crypto.randomUUID()`. The ID is on every response as
 * `x-request-id`, and on the request context as `c.get("requestId")`. Bodies are never changed.
 *
 * For a response with status 400 or more, or a thrown error, it writes one JSON line: level, event, requestId, method,
 * route (the matched pattern, never the raw path), status, errorCode, workspaceId and cfRay, each checked against a safe
 * pattern. Never a message, header, query string, request body or response body text. Successful responses write nothing.
 *
 * `handleRequestError` replaces Hono's default error handler, which prints the thrown error (message included): it
 * answers the same 500 `Internal Server Error` and prints nothing, so the structured line is the only trace.
 *
 * Story 14.14: `requestIds({ reportError })` also hands an unhandled error to a hook of the app (error-report.ts).
 */
import type { Context, ErrorHandler, MiddlewareHandler, Next } from "hono";
import { reportRequestError, trackAnswer } from "./error-report.ts";
import type { ReportError } from "./error-report.ts";

/** The response (and inbound request) header that carries the request ID. */
export const REQUEST_ID_HEADER = "x-request-id";

/** The request variable the ID is stored under: `c.get("requestId")`. */
export const REQUEST_ID_VAR = "requestId";

const INBOUND_ID = /^[A-Za-z0-9._:-]{8,128}$/;
const BODY_CODE = /^[A-Z0-9_]{1,64}$/;
const ERROR_NAME = /^[A-Za-z0-9_]{1,64}$/;
const METHOD = /^[A-Z]{1,16}$/;
const WORKSPACE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const CF_RAY = /^[A-Za-z0-9-]{1,64}$/;
/** A route pattern is the app's own text; still, only the characters a Hono pattern uses. */
const ROUTE = /^[A-Za-z0-9/_.:*{}()|?+\\[\]^$-]{1,256}$/;
/** Error bodies are small; a larger or unsized one is not read for its code. */
const MAX_BODY_BYTES = 16 * 1024;

/** The one line written for a failed request. */
export interface RequestFailedLine {
  level: "warn" | "error";
  event: "request_failed";
  requestId: string;
  method: string;
  route: string;
  status: number;
  errorCode?: string;
  workspaceId?: string;
  cfRay?: string;
}

/** The inbound ID when it is well-formed, otherwise a fresh one. */
function pickRequestId(inbound: string | null | undefined): string {
  return typeof inbound === "string" && INBOUND_ID.test(inbound) ? inbound : crypto.randomUUID();
}

export interface RequestIdsOptions {
  /** Called after the response for each unhandled error, with a redacted report. Off when left out. */
  reportError?: ReportError;
}

/** The middleware: register it first, before every other route and middleware of the app. */
export function requestIds(options: RequestIdsOptions = {}): MiddlewareHandler {
  const { reportError } = options;
  return async (c, next) => {
    const id = pickRequestId(c.req.header(REQUEST_ID_HEADER));
    c.set(REQUEST_ID_VAR as never, id as never);
    if (!reportError) return answer(c, next, id);
    const request = c.req.raw;
    const answered = trackAnswer(c);
    try {
      await answer(c, next, id, (line, thrown) => reportRequestError(c, request, reportError, line, thrown));
    } finally {
      answered();
    }
  };
}

async function answer(c: Context, next: Next, id: string, report?: (line: RequestFailedLine, thrown: unknown) => void): Promise<void> {
  try {
    await next();
  } catch (err) {
    // Only a thrown non-Error reaches here (Hono hands an Error to the app's error handler): log it, let it go on.
    const line = await failureLine(c, id, 500, err);
    writeLine(line);
    report?.(line, err);
    throw err;
  }
  setIdHeader(c, id);
  const thrown = c.error;
  if (c.res.status < 400 && !thrown) return;
  const line = await failureLine(c, id, c.res.status, thrown);
  writeLine(line);
  if (thrown) report?.(line, thrown);
}

/** The app's error handler (`app.onError`): Hono's default answer, without printing the error. */
export const handleRequestError: ErrorHandler = (err, c) => {
  const withResponse = err as { getResponse?: () => Response };
  if (typeof withResponse.getResponse === "function") {
    const res = withResponse.getResponse();
    return c.newResponse(res.body, res);
  }
  return c.text("Internal Server Error", 500);
};

function setIdHeader(c: Context, id: string): void {
  try {
    c.res.headers.set(REQUEST_ID_HEADER, id);
  } catch {
    // Immutable headers (a response passed through from fetch): copy it. A 101 upgrade cannot be copied; it goes as is.
    if (c.res.status === 101) return;
    const copy = new Response(c.res.body, c.res);
    copy.headers.set(REQUEST_ID_HEADER, id);
    c.res = copy;
  }
}

async function failureLine(c: Context, requestId: string, status: number, thrown: unknown): Promise<RequestFailedLine> {
  const line: RequestFailedLine = {
    level: status >= 500 || thrown !== undefined ? "error" : "warn",
    event: "request_failed",
    requestId,
    method: safe(c.req.method, METHOD) ?? "OTHER",
    route: matchedRoute(c),
    status,
  };
  const errorCode = thrown !== undefined ? thrownName(thrown) : await bodyCode(c.res);
  if (errorCode) line.errorCode = errorCode;
  const workspace = readVar(c, "workspace") as { id?: unknown } | undefined;
  const workspaceId = safe(workspace?.id, WORKSPACE_ID);
  if (workspaceId) line.workspaceId = workspaceId;
  const cfRay = safe(c.req.header("cf-ray"), CF_RAY);
  if (cfRay) line.cfRay = cfRay;
  return line;
}

function writeLine(line: RequestFailedLine): void {
  const text = JSON.stringify(line);
  if (line.level === "error") console.error(text);
  else console.log(text);
}

function safe(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === "string" && pattern.test(value) ? value : undefined;
}

function readVar(c: Context, key: string): unknown {
  try {
    return c.get(key as never);
  } catch {
    return undefined;
  }
}

/**
 * The pattern of the route that answered: the last matched route that is not a catch-all middleware (`*`, `/api/*`
 * registered for every method), or `unknown` when only those matched. Never the request's own path.
 */
function matchedRoute(c: Context): string {
  let routes: ReadonlyArray<{ method?: unknown; path?: unknown }> = [];
  try {
    routes = (c.req as unknown as { matchedRoutes?: ReadonlyArray<{ method?: unknown; path?: unknown }> }).matchedRoutes ?? [];
  } catch {
    routes = [];
  }
  for (let i = routes.length - 1; i >= 0; i--) {
    const { method, path } = routes[i]!;
    if (typeof path !== "string") continue;
    if (method === "ALL" && path.endsWith("*")) continue;
    return safe(path, ROUTE) ?? "unknown";
  }
  return "unknown";
}

function thrownName(thrown: unknown): string | undefined {
  try {
    return safe(thrown instanceof Error ? thrown.name : undefined, ERROR_NAME);
  } catch {
    return undefined; // A getter that throws: the line is still written, without a code.
  }
}

/** The app's own error code from a JSON error body (`error.code` or `code`), when it is code-shaped. */
async function bodyCode(res: Response): Promise<string | undefined> {
  if (!res.body || !/\bjson\b/i.test(res.headers.get("content-type") ?? "")) return undefined;
  const declared = res.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= MAX_BODY_BYTES)) return undefined;
  try {
    const text = await readCapped(res.clone().body!);
    if (text === undefined) return undefined;
    const body = JSON.parse(text) as { code?: unknown; error?: { code?: unknown } | unknown };
    const nested = body && typeof body.error === "object" && body.error !== null ? (body.error as { code?: unknown }).code : undefined;
    return safe(nested, BODY_CODE) ?? safe(body?.code, BODY_CODE);
  } catch {
    return undefined;
  }
}

/** The body as text, or undefined past MAX_BODY_BYTES (the copy is cancelled there; the response itself goes on). */
async function readCapped(stream: ReadableStream<Uint8Array>): Promise<string | undefined> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      // Not awaited: a cancelled tee branch settles only once the other branch (the caller's) is done too.
      reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(all);
}
