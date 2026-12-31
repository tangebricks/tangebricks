import type { Context, Hono } from "hono";
import { z } from "zod";
import { allowedOriginsFromEnv, isOriginAllowed } from "@tangebricks/sdk";
import type { ConnectedAppsEnder, TransactionalEmail, TransactionalEmailSender } from "@tangebricks/sdk";
import { createBetterAuth, sendAuthEmail } from "./auth.ts";
import { endAccessStatements } from "./end-access.ts";
import { requireAuth, type AuthAppEnv } from "./middleware.ts";
import { copyAuthHeaders, crossSiteRefusal } from "./sign-in-http.ts";
import { STEP_UP_CHECKS, emailProven, requireStepUp } from "./step-up.ts";
import { newTotpSecret, otpauthUrl } from "./totp.ts";
import {
  TWO_FACTOR_REQUIRED,
  createChallenge,
  endChallenge,
  findChallenge,
  newRecoveryCodes,
  parseCode,
  sealSecret,
  stepOf,
  takeAttempt,
  twoFactorOn,
  twoFactorReady,
  useCode,
} from "./two-factor.ts";
import type { CodeCheck, PendingSecondFactor } from "./two-factor.ts";

// Story 14.8: the second step of a sign-in, and a signed-in user's own two-factor settings.

export interface TwoFactorRoutesOptions {
  sessionDuration: number;
  passwords: boolean;
  mailer?: TransactionalEmailSender;
  /** Two-factor turned on or off ends every connected app, in the same batch. */
  connectedApps?: ConnectedAppsEnder;
  /** The Worker's waitUntil for a request, when it has one. */
  backgroundOf: (c: Context<AuthAppEnv>) => ((task: Promise<unknown>) => void) | undefined;
}

export const CodeBody = z.object({ code: z.string().min(6).max(40) });
export const VerifyBody = CodeBody.extend({ challenge: z.string().min(1).max(100) });

const NEEDS_CODE = "enter the code from your authenticator app, or a recovery code";

/**
 * The answer to a sign-in that needs its second step: 403 TWO_FACTOR_REQUIRED with a challenge for POST
 * /auth/two-factor/verify, in both error shapes the auth routes use. A browser in the middle of a redirect (OAuth, a
 * sign-in link) goes on to where it was going, with the challenge in the fragment, which no server sees.
 */
export async function twoFactorAnswer(c: Context<AuthAppEnv>, pending: PendingSecondFactor): Promise<Response> {
  const { token, expiresAt } = await createChallenge(c.env.DB, pending);
  c.header("cache-control", "no-store");
  if (pending.returnTo !== undefined) {
    const own = new URL(c.req.url).origin;
    let target = new URL("/", own);
    try {
      const wanted = new URL(pending.returnTo, own);
      if (isOriginAllowed(wanted.origin, c.req.url, allowedOriginsFromEnv(c.env))) target = wanted;
    } catch {
      // Not an address: the app's root.
    }
    target.hash = `two-factor=${encodeURIComponent(token)}`;
    return c.redirect(target.toString(), 302);
  }
  const problem = { code: TWO_FACTOR_REQUIRED, message: `one more step: ${NEEDS_CODE}` };
  return c.json({ ...problem, error: problem, twoFactor: { challenge: token, expiresAt } }, 403);
}

const invalidCode = (c: Context<AuthAppEnv>) => c.json({ error: { code: "INVALID_CODE", message: "the code is wrong or was already used" } }, 400);

function limited(c: Context<AuthAppEnv>, retryAfter: number): Response {
  c.header("retry-after", String(retryAfter));
  return c.json({ error: { code: "RATE_LIMITED", message: "too many codes tried for this account: try again later" } }, 429);
}

const refusedCode = (c: Context<AuthAppEnv>, check: Exclude<CodeCheck, { ok: true }>) =>
  check.reason === "limited" ? limited(c, check.retryAfter) : invalidCode(c);

/** What to answer when the tries cannot be counted (no database, no table): nothing is checked. */
function cannotCount(c: Context<AuthAppEnv>): Response {
  console.error("core-auth: a two-factor code was not checked: ATTEMPTS_UNAVAILABLE");
  return c.json({ error: { code: "RATE_LIMIT_UNAVAILABLE", message: "try again later" } }, 503);
}

/** An owner locked out by this cannot sign in to undo it, so the text does not tell them to. */
const NOTICE_ON =
  "If this was not you, someone else had access to your account: contact the app's support now. Without a code you cannot sign in, except with a passkey.\n";
const NOTICE = "If this was not you, sign in, sign out your other sessions and contact the app's support now.\n";
const notices = {
  on: {
    kind: "two-factor-on",
    subject: "Two-factor sign-in is on",
    text: `Signing in to your account now also needs a code from your authenticator app.\n\n${NOTICE_ON}`,
  },
  off: { kind: "two-factor-off", subject: "Two-factor sign-in was turned off", text: `Signing in to your account no longer needs a second step.\n\n${NOTICE}` },
  recoveryUsed: {
    kind: "recovery-code-used",
    subject: "A recovery code was used",
    text: `Someone used one of your recovery codes. It does not work again.\n\n${NOTICE}`,
  },
  recoveryNew: {
    kind: "recovery-codes-new",
    subject: "You have new recovery codes",
    text: `New recovery codes were made for your account. The old ones no longer work.\n\n${NOTICE}`,
  },
} satisfies Record<string, Pick<TransactionalEmail, "kind" | "subject" | "text">>;

type NoticeOptions = Pick<TwoFactorRoutesOptions, "mailer" | "backgroundOf">;

async function sendNotice(c: Context<AuthAppEnv>, options: NoticeOptions, userId: string, to: string, notice: keyof typeof notices): Promise<void> {
  if (!options.mailer) return;
  const task = sendAuthEmail(options.mailer, c.env, { to, userId, ...notices[notice] });
  const background = options.backgroundOf(c);
  if (background) background(task);
  else await task;
}

/** Uses up one code of a signed-in user with two-factor on; the refusal to answer with, or null. */
async function useCodeOrRefuse(c: Context<AuthAppEnv>, options: NoticeOptions, user: { id: string; email: string }, text: string): Promise<Response | null> {
  const check = await useCode(c.env, user.id, text).catch(() => null);
  if (!check) return cannotCount(c);
  if (!check.ok) return refusedCode(c, check);
  if (check.kind === "recovery") await sendNotice(c, options, user.id, user.email, "recoveryUsed");
  return null;
}

/**
 * For a change that a stolen session must not make alone, however fresh: with two-factor on, `twoFactorCode` in the body
 * has to be a code from the app or a recovery code, and is used up. The refusal to answer with, or null (also for a user
 * without two-factor). `action` completes the sentence "<action> needs ...".
 */
export async function secondFactorCodeRefusal(
  c: Context<AuthAppEnv>,
  options: NoticeOptions,
  user: { id: string; email: string },
  body: unknown,
  action: string,
): Promise<Response | null> {
  if (!(await twoFactorOn(c.env.DB, user.id))) return null;
  const code = (body as { twoFactorCode?: unknown } | null)?.twoFactorCode;
  if (typeof code !== "string" || code.length > 40) {
    return c.json(
      { error: { code: "TWO_FACTOR_CODE_REQUIRED", message: `${action} needs twoFactorCode: a code from your authenticator app, or a recovery code` } },
      403,
    );
  }
  const refused = await useCodeOrRefuse(c, options, user, code);
  // A code of its own: the email change also takes an emailed code, whose refusal is INVALID_CODE.
  if (refused?.status !== 400) return refused;
  return c.json({ error: { code: "INVALID_TWO_FACTOR_CODE", message: "the two-factor code is wrong or was already used" } }, 400);
}

export function registerTwoFactorRoutes(router: Hono<AuthAppEnv>, options: TwoFactorRoutesOptions): void {
  const notify = (c: Context<AuthAppEnv>, userId: string, to: string, notice: keyof typeof notices) => sendNotice(c, options, userId, to, notice);
  const noSession = (c: Context<AuthAppEnv>) => c.json({ error: { code: "UNAUTHENTICATED", message: "unauthenticated" } }, 401);
  const notOn = (c: Context<AuthAppEnv>) => c.json({ error: { code: "TWO_FACTOR_OFF", message: "two-factor sign-in is not on" } }, 409);
  const alreadyOn = (c: Context<AuthAppEnv>) => c.json({ error: { code: "TWO_FACTOR_ON", message: "two-factor sign-in is already on" } }, 409);
  const needsCode = (c: Context<AuthAppEnv>) => c.json({ error: { code: "VALIDATION_ERROR", message: NEEDS_CODE } }, 400);

  router.get("/auth/two-factor", requireAuth, async (c) => {
    const current = c.get("authSession");
    if (!current) return noSession(c);
    // Also the answer before migration 0003 has run, when there is no table to read.
    if (!(await twoFactorOn(c.env.DB, current.userId))) return c.json({ enabled: false, enabledAt: null, recoveryCodesLeft: 0 });
    const row = await c.env.DB.prepare('SELECT "enabledAt", "recoveryCodes" FROM "two_factor" WHERE "userId" = ? AND "enabledAt" IS NOT NULL')
      .bind(current.userId)
      .first<{ enabledAt: string; recoveryCodes: string }>();
    return c.json({
      enabled: Boolean(row),
      enabledAt: row?.enabledAt ?? null,
      recoveryCodesLeft: row ? row.recoveryCodes.split(/\s+/).filter(Boolean).length : 0,
    });
  });

  // Makes a new secret, shown in this answer only. Nothing changes at sign-in until a code from it is confirmed. A proven
  // email is required, as for a passkey: else whoever registers someone's address first could lock its owner out.
  router.post("/auth/two-factor/setup", requireAuth, requireStepUp("turning on two-factor sign-in", [emailProven, ...STEP_UP_CHECKS]), async (c) => {
    const current = c.get("authSession");
    if (!current) return noSession(c);
    if (!(await twoFactorReady(c.env.DB))) {
      return c.json({ error: { code: "MIGRATION_REQUIRED", message: "two-factor sign-in needs core-auth's migration 0003" } }, 503);
    }
    const secret = newTotpSecret();
    const saved = await c.env.DB.prepare(
      'INSERT INTO "two_factor" ("userId", "secret", "createdAt") VALUES (?, ?, ?) ' +
        'ON CONFLICT ("userId") DO UPDATE SET "secret" = excluded."secret", "createdAt" = excluded."createdAt", "lastUsedStep" = 0 WHERE "enabledAt" IS NULL',
    )
      .bind(current.userId, await sealSecret(c.env, current.userId, secret), new Date().toISOString())
      .run();
    if (Number(saved.meta?.changes ?? 0) === 0) return alreadyOn(c);
    c.header("cache-control", "no-store");
    return c.json({ secret, otpauthUrl: otpauthUrl(secret, new URL(c.req.url).hostname, current.email) });
  });

  // Turns it on with a first code. Every other session signed in without a second factor, so they all end here.
  router.post("/auth/two-factor/enable", requireAuth, requireStepUp("turning on two-factor sign-in", [emailProven, ...STEP_UP_CHECKS]), async (c) => {
    const current = c.get("authSession");
    if (!current) return noSession(c);
    const text = CodeBody.safeParse(await c.req.json().catch(() => null)).data?.code;
    if (!text) return needsCode(c);
    const db = c.env.DB;
    const { userId } = current;
    const row = await db
      .prepare('SELECT "secret", "enabledAt", "lastUsedStep" FROM "two_factor" WHERE "userId" = ?')
      .bind(userId)
      .first<{ secret: string; enabledAt: string | null; lastUsedStep: number }>();
    if (!row) return c.json({ error: { code: "TWO_FACTOR_NOT_SET_UP", message: "start with POST /auth/two-factor/setup" } }, 409);
    if (row.enabledAt) return alreadyOn(c);
    const parsed = parseCode(text);
    if (parsed?.kind !== "app") return invalidCode(c);
    const over = await takeAttempt(c.env, userId).catch(() => "failed" as const);
    if (over === "failed") return cannotCount(c);
    if (over) return limited(c, over.retryAfter);
    const step = await stepOf(c.env, userId, row.secret, parsed.code, row.lastUsedStep);
    if (step === null) return invalidCode(c);
    const recovery = await newRecoveryCodes(userId);
    const now = new Date().toISOString();
    // Of two devices doing this at once, the one that is late must not end the session of the other.
    const byThisRequest = {
      sql: 'EXISTS (SELECT 1 FROM "two_factor" WHERE "userId" = ? AND "enabledAt" IS NOT NULL AND "recoveryCodes" = ?)',
      values: [userId, recovery.stored],
    };
    const [enabled] = await db.batch([
      db
        .prepare('UPDATE "two_factor" SET "enabledAt" = ?, "lastUsedStep" = ?, "recoveryCodes" = ? WHERE "userId" = ? AND "enabledAt" IS NULL AND "secret" = ?')
        .bind(now, step, recovery.stored, userId, row.secret),
      db
        .prepare(`UPDATE "session" SET "secondFactorAt" = ? WHERE "id" = ? AND "userId" = ? AND ${byThisRequest.sql}`)
        .bind(now, current.id, userId, ...byThisRequest.values),
      ...endAccessStatements(db, userId, current.id, byThisRequest),
      ...(options.connectedApps?.allButStatements(db, userId, "", byThisRequest) ?? []),
    ]);
    if (Number(enabled?.meta?.changes ?? 0) !== 1) return c.json({ error: { code: "CONFLICT", message: "the set-up changed meanwhile: start again" } }, 409);
    await notify(c, userId, current.email, "on");
    c.header("cache-control", "no-store");
    return c.json({ ok: true, recoveryCodes: recovery.codes });
  });

  /** Uses up one code of the signed-in user; the refusal to answer with, or null. */
  const codeRefusal = async (c: Context<AuthAppEnv>, userId: string, email: string, text: string | undefined): Promise<Response | null> => {
    if (!(await twoFactorOn(c.env.DB, userId))) return notOn(c);
    if (!text) return needsCode(c);
    return useCodeOrRefuse(c, options, { id: userId, email }, text);
  };

  // Both need a code in the request itself, not only the step-up: a stolen session, however fresh, can do neither.
  router.post("/auth/two-factor/disable", requireAuth, requireStepUp("turning off two-factor sign-in"), async (c) => {
    const current = c.get("authSession");
    if (!current) return noSession(c);
    const body = CodeBody.safeParse(await c.req.json().catch(() => null));
    const refused = await codeRefusal(c, current.userId, current.email, body.data?.code);
    if (refused) return refused;
    // Off already, by another request: what was connected since stays.
    const stillOn = { sql: 'EXISTS (SELECT 1 FROM "two_factor" WHERE "userId" = ? AND "enabledAt" IS NOT NULL)', values: [current.userId] };
    await c.env.DB.batch([
      ...(options.connectedApps?.allButStatements(c.env.DB, current.userId, "", stillOn) ?? []),
      c.env.DB.prepare('DELETE FROM "two_factor" WHERE "userId" = ?').bind(current.userId),
    ]);
    await notify(c, current.userId, current.email, "off");
    return c.json({ ok: true });
  });

  router.post("/auth/two-factor/recovery-codes", requireAuth, requireStepUp("making new recovery codes"), async (c) => {
    const current = c.get("authSession");
    if (!current) return noSession(c);
    const body = CodeBody.safeParse(await c.req.json().catch(() => null));
    const refused = await codeRefusal(c, current.userId, current.email, body.data?.code);
    if (refused) return refused;
    const recovery = await newRecoveryCodes(current.userId);
    const saved = await c.env.DB.prepare('UPDATE "two_factor" SET "recoveryCodes" = ? WHERE "userId" = ? AND "enabledAt" IS NOT NULL')
      .bind(recovery.stored, current.userId)
      .run();
    if (Number(saved.meta?.changes ?? 0) !== 1) return notOn(c);
    await notify(c, current.userId, current.email, "recoveryNew");
    c.header("cache-control", "no-store");
    return c.json({ ok: true, recoveryCodes: recovery.codes });
  });

  // The second step of a sign-in. A page of another site may not complete one (it could sign a visitor in to an account
  // that is not theirs): the rule of sign-in links, except that a client without an Origin header (not a browser) passes.
  router.post("/auth/two-factor/verify", async (c) => {
    const refused = crossSiteRefusal(c);
    if (refused) return refused;
    const origin = c.req.header("origin");
    if (origin !== undefined && !isOriginAllowed(origin, c.req.url, allowedOriginsFromEnv(c.env))) {
      return c.json({ error: { code: "ORIGIN_REFUSED", message: "a sign-in is completed from the app's own origin only" } }, 403);
    }
    const body = VerifyBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: { code: "VALIDATION_ERROR", message: `challenge and code are required: ${NEEDS_CODE}` } }, 400);
    const db = c.env.DB;
    const expired = () => c.json({ error: { code: "CHALLENGE_EXPIRED", message: "this sign-in has expired: start again" } }, 401);
    const challenge = await findChallenge(db, body.data.challenge);
    if (!challenge) return expired();
    const check = await useCode(c.env, challenge.userId, body.data.code).catch(() => null);
    if (!check) return cannotCount(c);
    if (!check.ok) return refusedCode(c, check);
    // Told before the sign-in goes on: the code is gone even if the rest fails.
    if (check.kind === "recovery") {
      const owner = await db.prepare('SELECT "email" FROM "user" WHERE "id" = ?').bind(challenge.userId).first<{ email: string }>();
      if (owner) await notify(c, challenge.userId, owner.email, "recoveryUsed");
    }

    const auth = createBetterAuth(c.env, c.req.url, options.sessionDuration, undefined, {
      passwords: options.passwords,
      secondFactorPassedBy: { id: challenge.userId, email: challenge.email, endWaiting: (sessionId) => endChallenge(db, body.data.challenge, sessionId) },
    });
    const complete = (auth.api as unknown as { completeSecondFactor: (input: unknown) => Promise<Response> }).completeSecondFactor;
    const res = await complete({ body: { remember: challenge.remember }, headers: c.req.raw.headers, asResponse: true });
    if (!res.ok) return expired();
    copyAuthHeaders(res.headers, c);
    const data = (await res.json()) as { token: string; expiresAt: string; user: { id: string; email: string; name: string } };
    c.header("cache-control", "no-store");
    return c.json({
      token: data.token,
      user: { id: data.user.id, email: data.user.email, displayName: data.user.name },
      session: { token: data.token, expiresAt: data.expiresAt },
    });
  });
}
