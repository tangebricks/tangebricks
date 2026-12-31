// Story 16.8: POST /api/me/delete, a person deletes their own account (person-deletion.ts), and GET /api/me/account, what the
// page for it asks for. docs/sign-up-controls.md describes it for operators.
import { Hono } from "hono";
import { z } from "zod";
import { createStudioBetterAuth, resolveStudioCaller } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { FRESH_SIGN_IN_MS, deletePerson } from "../person-deletion.ts";
import { studioSandboxPlatformFor } from "../studio-sandbox-platform.ts";
import { canSendEmail } from "../sign-up-controls.ts";
import { contactOf, organizationsOf } from "../suspensions.ts";

const DeleteAccountSchema = z
  .object({
    password: z.string().min(1).max(256).optional(),
    account: z.string().min(1).max(128).optional(),
    organizations: z.array(z.string().max(128)).max(500).optional(),
  })
  .strict();

export function createAccountDeletionRoutes(): Hono<{ Bindings: StudioApiEnv }> {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  // For the account page: what it must ask before it deletes anything, and whom to ask when that is not possible.
  router.get("/api/me/account", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) return c.json({ error: resolved.error }, 401);
    if (resolved.caller.kind !== "session")
      return c.json({ error: { code: "FORBIDDEN_TOKEN_CALLER", message: "Only a signed-in person can open their account" } }, 403);
    const { userId, sessionId } = resolved.caller;
    const row = await c.env.STUDIO_DB.prepare(
      `SELECT s."createdAt" AS signed_in, EXISTS (SELECT 1 FROM "account" a WHERE a."userId" = s."userId" AND a."password" IS NOT NULL) AS has_password
       FROM "session" s WHERE s."id" = ? AND s."userId" = ?`,
    )
      .bind(sessionId, userId)
      .first<{ signed_in: string; has_password: number }>();
    const onlyMemberOf = (await organizationsOf(c.env.STUDIO_DB, userId)).filter((org) => org.otherMembers === 0).map(({ id, name }) => ({ id, name }));
    const age = Date.now() - Date.parse(String(row?.signed_in));
    return c.json({
      hasPassword: Number(row?.has_password) === 1,
      justSignedIn: age >= 0 && age < FRESH_SIGN_IN_MS,
      contact: contactOf(c.env),
      passwordReset: canSendEmail(c.env),
      onlyMemberOf,
    });
  });

  router.post("/api/me/delete", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) return c.json({ error: resolved.error }, 401);
    if (resolved.caller.kind !== "session")
      return c.json({ error: { code: "FORBIDDEN_TOKEN_CALLER", message: "Only a signed-in person can delete their account" } }, 403);
    const parsed = DeleteAccountSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      return c.json({ error: { code: "INVALID_ACCOUNT_DELETION", message: 'Send {"password": "..."}, or {} when you sign in without a password.' } }, 400);
    // A page can still show one account while this browser is signed in to another: only the one it shows may go.
    if (parsed.data.account !== undefined && parsed.data.account !== resolved.caller.userId)
      return c.json({ error: { code: "ACCOUNT_OTHER", message: "This browser is signed in to another account now. Nothing was deleted." } }, 409);
    await ensureStudioD1Schema(c.env.STUDIO_DB);
    const { status, body } = await deletePerson({
      env: c.env,
      request: c.req.raw,
      caller: resolved.caller,
      password: parsed.data.password ?? null,
      organizations: parsed.data.organizations ?? null,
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
