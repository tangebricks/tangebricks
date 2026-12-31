// Story 16.9: a request is answered only after all of it has arrived. Routes ask who sends it and then read the body, so
// somebody who holds the body back could have the first done, lose the account (a new password), and still finish the request.
import type { Context, MiddlewareHandler } from "hono";
import { resolveStudioCaller } from "./auth.ts";
import type { StudioApiEnv } from "./blueprint-do.ts";

const MIB = 1024 * 1024;
/** Story 14.15: what every route takes, and what is read before anybody asked who sends it. Nearly every request is smaller. */
const USUAL_MAX_MIB = 1;
/** For the routes in LARGE_BODIES, from somebody Studio knows. More than any of them needs. */
const LARGE_MAX_MIB = 32;
/**
 * The routes that take more: a project's file, changes and suggestions (up to 1 MiB of assets and imported APIs, longer as
 * JSON), also through MCP; an uploaded API description (2 MiB); a test, run or pin of a step, which carries what the steps
 * before it gave; a plan or deploy, which carries the SQL of custom migrations; rows for a table (1,000,000 characters); and the access list for a restore, which grows with the Studio.
 */
const LARGE_BODIES =
  /^\/(?:api\/projects\/[^/]+\/(?:import|ops|proposals|integrations\/import\/(?:preview|proposal)|workflows\/[^/]+\/(?:runs?|nodes\/[^/]+\/(?:test-step|pin))|runs\/[^/]+\/rerun|environments\/[^/]+\/(?:data\/seed|plan|deploy|promote))|(?:api\/)?mcp|api\/admin\/restore\/end-access)$/;

/** The whole body, or why not. `more` is asked once, when the body goes on after the usual size. */
async function readWhole(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  tooLarge: () => Response,
  more: () => Promise<Response | null>,
): Promise<Blob | Response> {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  let asked = false;
  // Leaving the loop cancels the rest.
  for await (const part of body as unknown as AsyncIterable<Uint8Array<ArrayBuffer>>) {
    size += part.byteLength;
    if (size > maxBytes) return tooLarge();
    if (size > USUAL_MAX_MIB * MIB && !asked) {
      asked = true;
      const refused = await more();
      if (refused) return refused;
    }
    parts.push(part);
  }
  return new Blob(parts);
}

/**
 * In front of everything that asks for the session. Requests without a sign-in or a token are left alone, and so are the
 * addresses in `signedPaths`, which check a signature of their own and may carry somebody else's `Authorization`.
 */
export function waitForWholeBody(signedPaths: ReadonlyArray<string | RegExp>): MiddlewareHandler<{ Bindings: StudioApiEnv }> {
  return async (c: Context<{ Bindings: StudioApiEnv }>, next) => {
    const { raw } = c.req;
    const { path } = c.req; // decoded, as the routes are matched
    const signed = signedPaths.some((known) => (typeof known === "string" ? path.startsWith(known) : known.test(path)));
    if (raw.body && !signed && (raw.headers.has("cookie") || raw.headers.has("authorization"))) {
      const maxMib = LARGE_BODIES.test(path) ? LARGE_MAX_MIB : USUAL_MAX_MIB;
      const tooLarge = () => c.json({ error: { code: "REQUEST_TOO_LARGE", message: `The request is larger than ${maxMib} MiB.` } }, 413);
      if (Number(raw.headers.get("content-length")) > maxMib * MIB) return tooLarge();
      const whole = await readWhole(raw.body, maxMib * MIB, tooLarge, async () => {
        const caller = await resolveStudioCaller(c.env, new Request(raw.url, { headers: raw.headers }));
        return caller.ok ? null : c.json({ error: caller.error }, caller.status);
      });
      if (whole instanceof Response) return whole;
      c.req.raw = new Request(raw.url, { method: raw.method, headers: raw.headers, body: whole, redirect: raw.redirect, signal: raw.signal });
    }
    await next();
  };
}
