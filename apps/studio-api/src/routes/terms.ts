// Story 16.9: a signed-in person accepts the terms of this Studio (terms.ts).
import { Hono } from "hono";
import { z } from "zod";
import { resolveStudioCaller } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { recordAcceptance, termsSettings } from "../terms.ts";

const AcceptSchema = z.object({ version: z.string().max(60) });

export function createTermsRoutes(): Hono<{ Bindings: StudioApiEnv }> {
  const router = new Hono<{ Bindings: StudioApiEnv }>();
  router.post("/api/me/terms", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) return c.json({ error: resolved.error }, 401);
    if (resolved.caller.kind !== "session")
      return c.json({ error: { code: "FORBIDDEN_TOKEN_CALLER", message: "Only a signed-in person can accept the terms" } }, 403);
    const { terms } = termsSettings(c.env);
    if (!terms) return c.json({ ok: true, needed: false });
    const parsed = AcceptSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: { code: "INVALID_TERMS_REQUEST", message: 'Send {"version": "..."}, the version you read.' } }, 400);
    // The version the person saw: what they did not see they did not accept.
    if (parsed.data.version !== terms.version)
      return c.json({ error: { code: "TERMS_CHANGED", message: "The terms have changed meanwhile. Reload the page and read the new ones." } }, 409);
    await ensureStudioD1Schema(c.env.STUDIO_DB);
    await recordAcceptance(c.env.STUDIO_DB, resolved.caller.userId, terms.version);
    return c.json({ ok: true });
  });
  return router;
}
