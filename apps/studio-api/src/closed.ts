// Story 16.10: PX_STUDIO_CLOSED puts Studio out of use, above all while its database is put back (docs/bad-days.md). It is a
// setting of the Worker and not a row, because the restore would take a row back too.
//
// What still answers: /healthz, signing in, and the operator routes. Signing in stays open for everybody on purpose: an
// operator's session or account may be gone after the restore, and nobody can do anything with a sign-in while this is set.
import { Hono } from "hono";
import type { StudioApiEnv } from "./blueprint-do.ts";

const OPEN_WHILE_CLOSED = /^\/api\/(auth|admin)\//;
const NOT_CLOSED = ["", "off", "false", "0", "no"];

/** Set to anything but these. A typing mistake closes Studio; it never opens it. */
export const isClosed = (env: { PX_STUDIO_CLOSED?: string }): boolean => !NOT_CLOSED.includes((env.PX_STUDIO_CLOSED ?? "").trim().toLowerCase());

export function createClosedGate(): Hono<{ Bindings: StudioApiEnv }> {
  const router = new Hono<{ Bindings: StudioApiEnv }>();
  router.use("*", async (c, next) => {
    if (!isClosed(c.env) || OPEN_WHILE_CLOSED.test(c.req.path)) return next();
    const message = "This Studio is closed for a short time while its operators work on it. Try again later.";
    return c.json({ error: { code: "STUDIO_CLOSED", message } }, 503, { "retry-after": "300", "cache-control": "no-store" });
  });
  return router;
}
