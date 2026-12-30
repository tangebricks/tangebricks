// Story 16.8: POST /api/me/delete, a person deletes their own account (person-deletion.ts). docs/sign-up-controls.md
// describes it for operators.
import { Hono } from "hono";
import { z } from "zod";
import { createStudioBetterAuth, resolveStudioCaller } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { deletePerson } from "../person-deletion.ts";
import { studioSandboxPlatformFor } from "../studio-sandbox-platform.ts";

const DeleteAccountSchema = z.object({ password: z.string().min(1).max(256).optional() }).strict();

export function createAccountDeletionRoutes(): Hono<{ Bindings: StudioApiEnv }> {
  const router = new Hono<{ Bindings: StudioApiEnv }>();
  router.post("/api/me/delete", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) return c.json({ error: resolved.error }, 401);
    if (resolved.caller.kind !== "session")
      return c.json({ error: { code: "FORBIDDEN_TOKEN_CALLER", message: "Only a signed-in person can delete their account" } }, 403);
    const parsed = DeleteAccountSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      return c.json({ error: { code: "INVALID_ACCOUNT_DELETION", message: 'Send {"password": "..."}, or {} when you sign in without a password.' } }, 400);
    await ensureStudioD1Schema(c.env.STUDIO_DB);
    const { status, body } = await deletePerson({
      env: c.env,
      request: c.req.raw,
      caller: resolved.caller,
      password: parsed.data.password ?? null,
      options: { sandboxPlatformFor: (project) => studioSandboxPlatformFor(c.env, project) },
    });
    if (body.ok === true) {
      // The session is gone already; this takes its cookie out of the browser.
      const left = await createStudioBetterAuth(c.env, c.req.url)
        .api.signOut({ headers: c.req.raw.headers, asResponse: true })
        .catch(() => null);
      for (const cookie of left?.headers.getSetCookie() ?? []) c.header("set-cookie", cookie, { append: true });
    }
    return c.json(body, status);
  });
  return router;
}
