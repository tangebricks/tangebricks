// Story 16.9: a request is answered only after all of it has arrived. Routes ask who sends it and then read the body, so
// somebody who holds the body back could have the first done, lose the account (a new password), and still finish the request.
import type { Context, Next } from "hono";

/** In front of everything that asks for the session. Requests without a sign-in or a token are left alone. */
export async function waitForWholeBody(c: Context, next: Next): Promise<void> {
  const { raw } = c.req;
  if (raw.body && (raw.headers.has("cookie") || raw.headers.has("authorization")))
    c.req.raw = new Request(raw, { method: raw.method, body: await raw.arrayBuffer() });
  await next();
}
