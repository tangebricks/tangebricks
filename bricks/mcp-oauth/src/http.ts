import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { APP_MCP_PATH } from "@tangebricks/sdk";
import { isLoopbackRedirect } from "./client.ts";
import type { ApiKeyRequestVariables, AppMcpAuditRecorder, D1Like } from "./types.ts";
import type { Counted } from "./limits.ts";

export interface McpOAuthEnv {
  Bindings: { DB: D1Like; MCP_OAUTH_SECRET?: string };
  Variables: ApiKeyRequestVariables;
}

export interface McpOAuthRouteOptions {
  /** The `audit-logging` capability: a connection that cannot be recorded is not made. */
  audit: AppMcpAuditRecorder;
  /** Where the app's own sign-in is, a path of the app. */
  signInPath?: string;
}

/** The app is its own authorization server: the issuer is the origin the request came to. */
export const issuerOf = (request: Request) => new URL(request.url).origin;
/** Codes and tokens may only travel encrypted: https, or http to this very computer while developing. */
export function isSecureAddress(request: Request): boolean {
  const url = new URL(request.url);
  return url.protocol === "https:" || isLoopbackRedirect(url.href);
}
/** The one resource a token is for. */
export const resourceOf = (request: Request) => `${issuerOf(request)}${APP_MCP_PATH}`;

/** An OAuth error answer (RFC 6749 section 5.2, RFC 7591 section 3.2.2). */
export function oauthError(c: Context, status: ContentfulStatusCode, error: string, description: string, headers: Record<string, string> = {}): Response {
  return c.json({ error, error_description: description }, status, { "cache-control": "no-store", ...headers });
}

/** The answer for a request over its limit, or one that could not be counted. */
export const tooMany = (c: Context, counted: Extract<Counted, { ok: false }>) =>
  oauthError(c, counted.status, "temporarily_unavailable", counted.status === 429 ? "Too many requests: wait, then try again" : "Try again later", {
    "retry-after": String(counted.retryAfter),
  });

export const notConfigured = (c: Context) => oauthError(c, 503, "temporarily_unavailable", "MCP_OAUTH_SECRET is not set");

/** The parameters as single values; null when one is given twice (the two readers of a request must not disagree). */
export function singleValues(params: URLSearchParams): Record<string, string> | null {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [name, value] of params) {
    if (name in out) return null;
    out[name] = value;
  }
  return out;
}

/** A form body of at most `cap` bytes; null when it is something else, longer, or repeats a field. */
export async function readForm(c: Context, cap: number): Promise<Record<string, string> | null> {
  if (!/^application\/x-www-form-urlencoded\s*(;|$)/i.test(c.req.header("content-type") ?? "")) return null;
  const text = await readText(c, cap);
  return text === null ? null : singleValues(new URLSearchParams(text));
}

/** The body as text, read no further than `cap` bytes; null when it is longer. */
export async function readText(c: Context, cap: number): Promise<string | null> {
  const reader = c.req.raw.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  for (let size = 0; ;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > cap) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

export interface SignedIn {
  userId: string;
  sessionId: string;
  email: string;
  emailVerified: boolean;
  signedInAt: string | undefined;
}

/** The person signed in with a session of core-auth, or null. An API key or an app's token never counts. */
export function signedIn(c: Context<McpOAuthEnv>): SignedIn | null {
  const session = c.get("authSession" as never) as { id: string; userId: string; email: string; emailVerified?: boolean; signedInAt?: string } | undefined;
  if (!session || !session.id || c.get("user")?.uid !== session.userId || c.get("authenticatedBy")) return null;
  return {
    userId: session.userId,
    sessionId: session.id,
    email: session.email,
    emailVerified: session.emailVerified === true,
    signedInAt: session.signedInAt,
  };
}

/** The request comes from a page of this app itself. Origins the app allows for its API do not count, and neither does `null`. */
export const fromOwnPage = (request: Request) => request.headers.get("origin") === issuerOf(request);
