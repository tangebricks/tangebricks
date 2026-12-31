// Story 16.9: a request is answered only after all of it has arrived. Routes ask who sends it and then read the body, so
// somebody who holds the body back could have the first done, lose the account (a new password), and still finish the request.
import type { Context, Next } from "hono";

/** More than any route takes: an uploaded API description has 2 MiB, and the list for a restore grows with the Studio. */
export const WHOLE_BODY_MAX_BYTES = 32 * 1024 * 1024;

async function readWhole(body: ReadableStream<Uint8Array>): Promise<Blob | null> {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for await (const part of body as unknown as AsyncIterable<Uint8Array<ArrayBuffer>>) {
    size += part.byteLength;
    if (size > WHOLE_BODY_MAX_BYTES) return null; // leaving the loop cancels the rest
    parts.push(part);
  }
  return new Blob(parts);
}

/** In front of everything that asks for the session. Requests without a sign-in or a token are left alone. */
export async function waitForWholeBody(c: Context, next: Next): Promise<Response | void> {
  const { raw } = c.req;
  if (raw.body && (raw.headers.has("cookie") || raw.headers.has("authorization"))) {
    const whole = await readWhole(raw.body);
    if (!whole) return c.json({ error: { code: "REQUEST_TOO_LARGE", message: "The request is larger than 32 MiB." } }, 413);
    c.req.raw = new Request(raw.url, { method: raw.method, headers: raw.headers, body: await whole.arrayBuffer(), redirect: raw.redirect, signal: raw.signal });
  }
  await next();
}
