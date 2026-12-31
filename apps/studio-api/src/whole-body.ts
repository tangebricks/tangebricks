// Story 16.9: a request is answered only after all of it has arrived. Routes ask who sends it and then read the body, so
// somebody who holds the body back could have the first done, lose the account (a new password), and still finish the request.
import type { Context, MiddlewareHandler } from "hono";
import { resolveStudioCaller } from "./auth.ts";
import type { StudioApiEnv } from "./blueprint-do.ts";

/** More than any route takes: an uploaded API description has 2 MiB, and the list for a restore grows with the Studio. */
const WHOLE_BODY_MAX_BYTES = 32 * 1024 * 1024;
/** Story 14.15: what is read of a request before anybody asked who sends it. Nearly every request is smaller. */
const BEFORE_SIGN_IN_MAX_BYTES = 1024 * 1024;

/** The whole body, or why not. `more` is asked once, when the body goes on after the first MiB. */
async function readWhole(body: ReadableStream<Uint8Array>, tooLarge: () => Response, more: () => Promise<Response | null>): Promise<Blob | Response> {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  let asked = false;
  // Leaving the loop cancels the rest.
  for await (const part of body as unknown as AsyncIterable<Uint8Array<ArrayBuffer>>) {
    size += part.byteLength;
    if (size > WHOLE_BODY_MAX_BYTES) return tooLarge();
    if (size > BEFORE_SIGN_IN_MAX_BYTES && !asked) {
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
    const { pathname } = new URL(raw.url);
    const signed = signedPaths.some((path) => (typeof path === "string" ? pathname.startsWith(path) : path.test(pathname)));
    if (raw.body && !signed && (raw.headers.has("cookie") || raw.headers.has("authorization"))) {
      const tooLarge = () => c.json({ error: { code: "REQUEST_TOO_LARGE", message: "The request is larger than 32 MiB." } }, 413);
      if (Number(raw.headers.get("content-length")) > WHOLE_BODY_MAX_BYTES) return tooLarge();
      const whole = await readWhole(raw.body, tooLarge, async () => {
        const caller = await resolveStudioCaller(c.env, new Request(raw.url, { headers: raw.headers }));
        return caller.ok ? null : c.json({ error: caller.error }, caller.status);
      });
      if (whole instanceof Response) return whole;
      c.req.raw = new Request(raw.url, { method: raw.method, headers: raw.headers, body: whole, redirect: raw.redirect, signal: raw.signal });
    }
    await next();
  };
}
