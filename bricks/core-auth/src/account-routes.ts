import type { Context, Hono } from "hono";
import { z } from "zod";
import { withD1Retry } from "@tangebricks/sdk";
import type { AccountDeletionGuard, ConnectedAppsEnder, TransactionalEmailSender } from "@tangebricks/sdk";
import { accountDeletedEmail, createBetterAuth, emailChangedEmail, normalizeAuthHeaders, sendAuthEmail } from "./auth.ts";
import { requireAuth, type AuthAppEnv } from "./middleware.ts";
import { deviceLabel } from "./device-label.ts";
import { endAccessStatements } from "./end-access.ts";
import { unlinkStatements } from "./provider-links.ts";
import { STEP_UP_CHECKS, emailProven, requireStepUp } from "./step-up.ts";
import { secondFactorCodeRefusal } from "./two-factor-routes.ts";

// Story 14.7: a signed-in user's own sessions, email change and account deletion. Every statement names the caller's own
// user id, taken from the session and never from the request.

/** The most sessions GET /auth/sessions lists (the caller's current one is always among them). */
export const SESSION_LIST_LIMIT = 100;

export interface AccountRoutesOptions {
  sessionDuration: number;
  passwords: boolean;
  mailer?: TransactionalEmailSender;
  accountDeletionGuard?: AccountDeletionGuard;
  connectedApps?: ConnectedAppsEnder;
  /** The Worker's waitUntil for a request, when it has one. */
  backgroundOf: (c: Context<AuthAppEnv>) => ((task: Promise<unknown>) => void) | undefined;
}

type CurrentSession = NonNullable<Context<AuthAppEnv>["var"]["authSession"]>;

export const EmailChangeRequestBody = z.object({ newEmail: z.string().email().max(255) });
// `twoFactorCode` is described here and checked by secondFactorCodeRefusal, which has an answer of its own for a bad one.
const twoFactorCode = z.unknown().meta({ type: "string", maxLength: 40, description: "Needed when the caller has two-factor sign-in on" }).optional();
export const EmailChangeConfirmBody = z.object({ newEmail: z.string().email().max(255), code: z.string().regex(/^\d{6}$/), twoFactorCode });
export const DeleteAccountBody = z.object({ twoFactorCode });

/** Better Auth's codes for a wrong, used, expired or exhausted emailed code. */
const BAD_CODE = new Set(["INVALID_OTP", "OTP_EXPIRED", "TOO_MANY_ATTEMPTS"]);

/**
 * The core-auth session of the request, or null. `requireAuth` also lets a user through that another identity
 * middleware set; that user has no core-auth session, so there is nothing here to list, revoke or change.
 */
function currentSession(c: Context<AuthAppEnv>): CurrentSession | null {
  return c.get("authSession") ?? null;
}

const noSession = (c: Context<AuthAppEnv>) => c.json({ error: { code: "UNAUTHENTICATED", message: "unauthenticated" } }, 401);

export function registerAccountRoutes(router: Hono<AuthAppEnv>, options: AccountRoutesOptions): void {
  /** Better Auth's sign-out: removes the session row if it is still there and answers the headers that clear the cookie. */
  const clearSessionCookie = async (c: Context<AuthAppEnv>): Promise<void> => {
    const { headers } = normalizeAuthHeaders(c.req.raw.headers);
    const res = await createBetterAuth(c.env, c.req.url, options.sessionDuration)
      .api.signOut({ headers, asResponse: true })
      .catch(() => null);
    const cookie = res?.headers.get("set-cookie");
    if (cookie) c.header("set-cookie", cookie);
  };

  const notify = async (c: Context<AuthAppEnv>, message: Parameters<typeof sendAuthEmail>[2]): Promise<void> => {
    if (!options.mailer) return;
    const task = sendAuthEmail(options.mailer, c.env, message);
    const background = options.backgroundOf(c);
    if (background) background(task);
    else await task;
  };

  router.get("/auth/sessions", requireAuth, async (c) => {
    const current = currentSession(c);
    if (!current) return noSession(c);
    const rows = await c.env.DB.prepare(
      'SELECT "id", "userAgent", "ipAddress", "createdAt", "updatedAt", "expiresAt" FROM "session" WHERE "userId" = ? AND "expiresAt" > ? ' +
        'ORDER BY ("id" = ?) DESC, "updatedAt" DESC LIMIT ?',
    )
      .bind(current.userId, new Date().toISOString(), current.id, SESSION_LIST_LIMIT)
      .all<{ id: string; userAgent: string | null; ipAddress: string | null; createdAt: string; updatedAt: string; expiresAt: string }>();
    return c.json({
      sessions: (rows.results ?? []).map((row) => ({
        id: row.id,
        current: row.id === current.id,
        device: deviceLabel(row.userAgent),
        userAgent: row.userAgent ? row.userAgent.slice(0, 300) : null,
        ipAddress: row.ipAddress || null,
        signedInAt: row.createdAt,
        lastUsedAt: row.updatedAt,
        expiresAt: row.expiresAt,
      })),
    });
  });

  // Signs out every other session of the caller (the one making the request stays) and ends any password-reset link still
  // in the mail, which could open a new one.
  router.post("/auth/sessions/revoke-others", requireAuth, async (c) => {
    const current = currentSession(c);
    if (!current) return noSession(c);
    const [sessions] = await c.env.DB.batch([
      ...endAccessStatements(c.env.DB, current.userId, current.id),
      ...(options.connectedApps?.allButStatements(c.env.DB, current.userId, current.id) ?? []),
    ]);
    return c.json({ ok: true, revoked: Number(sessions?.meta?.changes ?? 0) });
  });

  // Another user's session id answers like one that does not exist.
  router.delete("/auth/sessions/:id", requireAuth, async (c) => {
    const current = currentSession(c);
    if (!current) return noSession(c);
    const id = c.req.param("id");
    // Story 14.10: ending another session also ends the apps connected in it; signing this one out does not.
    const [res] = await c.env.DB.batch([
      c.env.DB.prepare('DELETE FROM "session" WHERE "id" = ? AND "userId" = ?').bind(id, current.userId),
      ...(id === current.id ? [] : (options.connectedApps?.sessionStatements(c.env.DB, current.userId, id) ?? [])),
    ]);
    if (Number(res?.meta?.changes ?? 0) === 0) return c.json({ error: { code: "NOT_FOUND", message: "session not found" } }, 404);
    if (id === current.id) await clearSessionCookie(c);
    return c.json({ ok: true });
  });

  /** Calls one of Better Auth's email-change endpoints inside this Worker (they are not offered over HTTP). */
  const callEmailChange = async (c: Context<AuthAppEnv>, { userId, id }: CurrentSession, endpoint: "request-email-change" | "change-email", body: unknown) => {
    const background = options.backgroundOf(c);
    const auth = createBetterAuth(c.env, c.req.url, options.sessionDuration, c.req.raw.headers, {
      passwords: options.passwords,
      mailer: options.mailer!,
      emailChangeFor: userId,
      emailChangeSession: id,
      ...(options.connectedApps ? { connectedApps: options.connectedApps } : {}),
      ...(background ? { background } : {}),
    });
    const { headers } = normalizeAuthHeaders(c.req.raw.headers);
    headers.delete("content-length");
    headers.set("content-type", "application/json");
    return auth.handler(new Request(new URL(`/api/auth/email-otp/${endpoint}`, c.req.url), { method: "POST", headers, body: JSON.stringify(body) }));
  };

  const emailChangeStepUp = requireStepUp("changing your email", [emailProven, ...STEP_UP_CHECKS]);

  // Sends a code to the new address. The answer is the same when that address already has an account (no mail goes then).
  router.post("/auth/email-change/request", requireAuth, emailChangeStepUp, async (c) => {
    if (!options.mailer) return c.notFound();
    const current = currentSession(c);
    if (!current) return noSession(c);
    const parsed = EmailChangeRequestBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: { code: "VALIDATION_ERROR", message: "newEmail must be an email address" } }, 400);
    if (parsed.data.newEmail.toLowerCase() === current.email.toLowerCase()) {
      return c.json({ error: { code: "EMAIL_UNCHANGED", message: "that is already your email" } }, 400);
    }
    const res = await callEmailChange(c, current, "request-email-change", { newEmail: parsed.data.newEmail });
    if (res.status === 429) return c.json({ error: { code: "RATE_LIMITED", message: "too many requests: try again later" } }, 429);
    if (!res.ok) return c.json({ error: { code: "EMAIL_CHANGE_FAILED", message: "the email change could not be started" } }, 400);
    return c.json({ ok: true });
  });

  // Completes the change with the code. With two-factor on it needs a code of that kind too (`twoFactorCode`). The caller's
  // session stays; every other session, any password-reset link still in the old mailbox and every linked provider stops
  // working (story 14.9: a provider account of the old address, a former employer's for one, would still sign in); the old
  // address is told. Passkeys stay.
  router.post("/auth/email-change/confirm", requireAuth, emailChangeStepUp, async (c) => {
    if (!options.mailer) return c.notFound();
    const current = currentSession(c);
    if (!current) return noSession(c);
    const body: unknown = await c.req.json().catch(() => null);
    const parsed = EmailChangeConfirmBody.safeParse(body);
    if (!parsed.success) return c.json({ error: { code: "VALIDATION_ERROR", message: "newEmail and the 6-digit code are required" } }, 400);
    if (parsed.data.newEmail.toLowerCase() === current.email.toLowerCase()) {
      return c.json({ error: { code: "EMAIL_UNCHANGED", message: "that is already your email" } }, 400);
    }
    // Before the emailed code is looked at, so a wrong app code does not use that one up.
    const refused = await secondFactorCodeRefusal(c, options, { id: current.userId, email: current.email }, body, "changing your email");
    if (refused) return refused;
    const res = await callEmailChange(c, current, "change-email", { newEmail: parsed.data.newEmail, otp: parsed.data.code });
    if (!res.ok) {
      if (res.status === 429) return c.json({ error: { code: "RATE_LIMITED", message: "too many requests: try again later" } }, 429);
      const refused = (await res.json().catch(() => ({}))) as { code?: string };
      if (refused.code && BAD_CODE.has(refused.code)) {
        return c.json({ error: { code: "INVALID_CODE", message: "the code is wrong, expired or already used: ask for a new one" } }, 400);
      }
      // An error after the write (a lost connection, say) must not skip what follows a change: ask the database.
      const row = await c.env.DB.prepare('SELECT "email" FROM "user" WHERE "id" = ?').bind(current.userId).first<{ email: string }>();
      if (row?.email !== parsed.data.newEmail.toLowerCase()) {
        if (res.status === 401) return noSession(c); // Story 14.39: this session was ended meanwhile.
        if (res.status >= 500) return c.json({ error: { code: "EMAIL_CHANGE_FAILED", message: "the email was not changed: try again" } }, 500);
        return c.json({ error: { code: "EMAIL_CHANGE_FAILED", message: "the email was not changed: that address may already have an account" } }, 409);
      }
    }
    const db = c.env.DB;
    // One batch, so both happened or neither did.
    const cleaned = await withD1Retry(() => db.batch([...endAccessStatements(db, current.userId, current.id), ...unlinkStatements(db, current.userId)])).then(
      () => true,
      () => false,
    );
    if (!cleaned) console.error("core-auth: email changed, but the other sessions and linked providers were not removed: REVOKE_FAILED");
    await notify(c, emailChangedEmail(current.email, current.userId, cleaned));
    return c.json({ ok: true, email: parsed.data.newEmail.toLowerCase(), otherSessionsRevoked: cleaned, providersUnlinked: cleaned });
  });

  // Deletes the caller's account: the user, every session, linked sign-in and passkey, and (through the workspace brick's
  // guard) their memberships, in one batch. The last owner of a workspace is refused. With two-factor on it needs a code
  // (`twoFactorCode`).
  router.post("/auth/account/delete", requireAuth, requireStepUp("deleting your account"), async (c) => {
    const current = currentSession(c);
    if (!current) return noSession(c);
    const db = c.env.DB;
    const guard = options.accountDeletionGuard;
    const refusal = guard ? await guard.refusal(db, current.userId) : null;
    if (refusal) return c.json({ error: refusal }, 409);
    const body = DeleteAccountBody.safeParse(await c.req.json().catch(() => null)).data;
    const refused = await secondFactorCodeRefusal(c, options, { id: current.userId, email: current.email }, body, "deleting your account");
    if (refused) return refused;
    try {
      await db.batch([
        ...(guard ? guard.statements(db, current.userId) : []),
        ...endAccessStatements(db, current.userId, ""),
        db.prepare('DELETE FROM "account" WHERE "userId" = ?').bind(current.userId),
        // Passkeys and two-factor settings go with their user (ON DELETE CASCADE).
        db.prepare('DELETE FROM "user" WHERE "id" = ?').bind(current.userId),
      ]);
    } catch (error) {
      // The guard's statements abort the batch when the user became a last owner after the check: nothing was deleted.
      const late = guard ? await guard.refusal(db, current.userId) : null;
      if (late) return c.json({ error: late }, 409);
      throw error;
    }
    await clearSessionCookie(c);
    await notify(c, accountDeletedEmail(current.email));
    return c.json({ ok: true });
  });
}
