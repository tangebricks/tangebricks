import { effectiveRateLimit, hitRateLimit, rateLimitStorageKey, sealJson, sha256HexString, unsealJson } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { groundsSql } from "./end-access.ts";
import { base32Encode, matchTotp } from "./totp.ts";

// Story 14.8: the second factor of a user (an authenticator app, or a recovery code) and the challenge between the two
// steps of a sign-in. Better Auth's own two-factor plugin is not used: it asks for the second factor only after a
// password, so emailed codes, links and OAuth would skip it; it accepts one code twice; and it keeps recovery codes
// readable. README, "Two-factor sign-in", has the details.

/** What this module needs of the Worker's env. */
export interface TwoFactorEnv {
  DB: D1Like;
  BETTER_AUTH_SECRET?: string;
}

/** How long the second step of a sign-in may take. */
export const TWO_FACTOR_CHALLENGE_SECONDS = 10 * 60;
export const RECOVERY_CODE_COUNT = 10;
/**
 * Codes one account may try, right or wrong, at sign-in and in its settings together. Counted in the database before the
 * code is looked at, so parallel guesses count too; PX_RATE_LIMITS overrides them by bucket.
 */
export const TWO_FACTOR_ACCOUNT_LIMITS = [
  { bucket: "auth-two-factor-account", limit: 10, windowSeconds: 600 },
  { bucket: "auth-two-factor-account-day", limit: 30, windowSeconds: 86_400 },
] as const;

export const TWO_FACTOR_REQUIRED = "TWO_FACTOR_REQUIRED";
const CHALLENGE_PREFIX = "two-factor:";

/** A database from before migration 0003 has no table, so nobody can have turned two-factor on. */
const noTable = (error: unknown): boolean => /no such table: \W*two_factor\b/i.test(error instanceof Error ? error.message : String(error));

const seal = (env: TwoFactorEnv, userId: string) => ({
  keyMaterial: env.BETTER_AUTH_SECRET,
  keyName: "BETTER_AUTH_SECRET",
  domain: "core-auth-two-factor-v1",
  associatedData: userId,
});
export const sealSecret = (env: TwoFactorEnv, userId: string, secret: string): Promise<string> => sealJson(secret, seal(env, userId));

/** Whether a user has two-factor sign-in on. Any database error but a missing table is thrown: never read as "off". */
export async function twoFactorOn(db: D1Like, userId: string): Promise<boolean> {
  try {
    return Boolean(await db.prepare('SELECT 1 AS "on" FROM "two_factor" WHERE "userId" = ? AND "enabledAt" IS NOT NULL').bind(userId).first());
  } catch (error) {
    if (noTable(error)) return false;
    throw error;
  }
}

/** False when the database is from before migration 0003. */
export async function twoFactorReady(db: D1Like): Promise<boolean> {
  try {
    await db.prepare('SELECT 1 FROM "two_factor" LIMIT 1').first();
    return true;
  } catch (error) {
    if (noTable(error)) return false;
    throw error;
  }
}

/** When this session passed the second factor: "off" for a user without one, null when it never did. */
export async function secondFactorTime(db: D1Like, userId: string, sessionId: string): Promise<"off" | number | null> {
  if (!(await twoFactorOn(db, userId))) return "off";
  const row = await db
    .prepare('SELECT "secondFactorAt" AS "at" FROM "session" WHERE "id" = ? AND "userId" = ?')
    .bind(sessionId, userId)
    .first<{ at: string | null }>();
  const at = row?.at ? new Date(row.at).getTime() : Number.NaN;
  return Number.isFinite(at) ? at : null;
}

/** New recovery codes (80 random bits each) and their digests as the row stores them. */
export async function newRecoveryCodes(userId: string): Promise<{ codes: string[]; stored: string }> {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () => base32Encode(crypto.getRandomValues(new Uint8Array(10))));
  const digests = await Promise.all(codes.map((code) => recoveryDigest(userId, code)));
  return { codes: codes.map((code) => code.match(/.{4}/g)!.join("-")), stored: digests.join(" ") };
}
// A plain digest is enough for 80 random bits, and keeps the codes working if BETTER_AUTH_SECRET is replaced.
const recoveryDigest = (userId: string, code: string): Promise<string> => sha256HexString(`core-auth-recovery-v1:${userId}:${code}`);

/** A typed code: 6 digits from the app, or a recovery code; null for anything else. Spaces and dashes do not matter. */
export function parseCode(text: string): { kind: "app" | "recovery"; code: string } | null {
  const code = text.replace(/[\s-]/g, "").toUpperCase();
  if (/^\d{6}$/.test(code)) return { kind: "app", code };
  if (/^[A-Z2-7]{16}$/.test(code)) return { kind: "recovery", code };
  return null;
}

export type CodeCheck = { ok: true; kind: "app" | "recovery" } | { ok: false; reason: "wrong" } | { ok: false; reason: "limited"; retryAfter: number };

/** Counts one try against the account's limits. Throws when it cannot count, so nothing is checked then. */
export async function takeAttempt(env: TwoFactorEnv, userId: string): Promise<{ retryAfter: number } | null> {
  for (const rule of TWO_FACTOR_ACCOUNT_LIMITS) {
    const { limit, windowSeconds } = effectiveRateLimit(rule, (env as { PX_RATE_LIMITS?: unknown }).PX_RATE_LIMITS);
    const hit = await hitRateLimit(env.DB, await rateLimitStorageKey(rule.bucket, userId), limit, windowSeconds);
    if (!hit.allowed) return { retryAfter: hit.retryAfter };
  }
  return null;
}

/** The step a code matches, for a stored secret; null when it does not match or the secret no longer opens. */
export async function stepOf(env: TwoFactorEnv, userId: string, sealed: string, code: string, lastUsedStep: number): Promise<number | null> {
  let secret: string;
  try {
    secret = await unsealJson<string>(sealed, seal(env, userId));
  } catch {
    console.error("core-auth: a two-factor secret does not open (was BETTER_AUTH_SECRET replaced?): UNSEAL_FAILED");
    return null;
  }
  return matchTotp(secret, code, lastUsedStep, Date.now());
}

/**
 * Checks and uses up one code of a user with two-factor on. Each kind is consumed by a single conditional UPDATE, so of
 * several requests with the same code only one gets `ok`.
 */
export async function useCode(env: TwoFactorEnv, userId: string, text: string): Promise<CodeCheck> {
  const parsed = parseCode(text);
  if (!parsed) return { ok: false, reason: "wrong" };
  const limited = await takeAttempt(env, userId);
  if (limited) return { ok: false, reason: "limited", retryAfter: limited.retryAfter };
  const db = env.DB;
  let changes = 0;
  if (parsed.kind === "app") {
    const row = await db
      .prepare('SELECT "secret", "lastUsedStep" FROM "two_factor" WHERE "userId" = ? AND "enabledAt" IS NOT NULL')
      .bind(userId)
      .first<{ secret: string; lastUsedStep: number }>();
    const step = row ? await stepOf(env, userId, row.secret, parsed.code, row.lastUsedStep) : null;
    if (row && step !== null) {
      const used = await db
        .prepare('UPDATE "two_factor" SET "lastUsedStep" = ? WHERE "userId" = ? AND "secret" = ? AND "enabledAt" IS NOT NULL AND "lastUsedStep" < ?')
        .bind(step, userId, row.secret, step)
        .run();
      changes = Number(used.meta?.changes ?? 0);
    }
  } else {
    const digest = await recoveryDigest(userId, parsed.code);
    const used = await db
      .prepare(
        `UPDATE "two_factor" SET "recoveryCodes" = trim(replace("recoveryCodes", ?, '')) WHERE "userId" = ? AND "enabledAt" IS NOT NULL AND instr("recoveryCodes", ?) > 0`,
      )
      .bind(digest, userId, digest)
      .run();
    changes = Number(used.meta?.changes ?? 0);
  }
  return changes === 1 ? { ok: true, kind: parsed.kind } : { ok: false, reason: "wrong" };
}

/** A sign-in whose first step succeeded for a user with two-factor on. */
export interface PendingSecondFactor {
  userId: string;
  /** False when the user asked not to be remembered (the session cookie ends with the browser). */
  remember: boolean;
  /** Where a browser that is being redirected (OAuth, a link) was going. */
  returnTo?: string;
  /** The provider the first step was made with, if it was one, and the id of the account there. */
  provider?: string | undefined;
  accountId?: string | undefined;
  /** The user's email as the first step found it. */
  email?: string | undefined;
  /** The stored hash the first step's password was checked against, if it was one. */
  password?: string | undefined;
}

const challengeId = async (token: string): Promise<string> => `${CHALLENGE_PREFIX}${await sha256HexString(token)}`;

/**
 * Starts the second step: a random token, stored as its digest in Better Auth's `verification` table (value: the user id,
 * as for a password reset, so ending a user's access ends their challenges too). On its own it opens nothing.
 */
export async function createChallenge(db: D1Like, pending: PendingSecondFactor): Promise<{ token: string; expiresAt: string }> {
  // The suffix says how long the session is wanted; the whole token is hashed, so it cannot be edited.
  const token = `${base32Encode(crypto.getRandomValues(new Uint8Array(20)))}${pending.remember ? "" : ".session"}`;
  const now = Date.now();
  const at = new Date(now).toISOString();
  const expiresAt = new Date(now + TWO_FACTOR_CHALLENGE_SECONDS * 1000).toISOString();
  // Nothing is stored when what the first step rests on is no longer the user's (stories 14.9, 14.36 and 14.39: the provider
  // was unlinked, the email or the password changed), so its challenge answers as an expired one.
  const { provider, accountId, email, password } = pending;
  const grounds = groundsSql({ provider, accountId, email, password });
  await db.batch([
    db.prepare(`DELETE FROM "verification" WHERE "value" = ? AND "identifier" LIKE '${CHALLENGE_PREFIX}%' AND "expiresAt" < ?`).bind(pending.userId, at),
    db
      .prepare(
        'INSERT INTO "verification" ("id", "identifier", "value", "expiresAt", "createdAt", "updatedAt") SELECT ?, ?, ?, ?, ?, ? ' +
          `WHERE EXISTS (SELECT 1 FROM "user" u WHERE ${grounds.sql})`,
      )
      .bind(crypto.randomUUID(), await challengeId(token), pending.userId, expiresAt, at, at, pending.userId, ...grounds.values),
  ]);
  return { token, expiresAt };
}

/** Ends every sign-in of a user that waits for its second step. */
export const endChallengesStatement = (db: D1Like, userId: string) =>
  db.prepare(`DELETE FROM "verification" WHERE "value" = ? AND "identifier" LIKE '${CHALLENGE_PREFIX}%'`).bind(userId);

/** The user a live challenge is for, or null. */
export async function findChallenge(db: D1Like, token: string): Promise<{ userId: string; email: string; remember: boolean } | null> {
  const row = await db
    .prepare(
      'SELECT v."value" AS "value", u."email" AS "email" FROM "verification" v JOIN "user" u ON u."id" = v."value" WHERE v."identifier" = ? AND v."expiresAt" > ?',
    )
    .bind(await challengeId(token), new Date().toISOString())
    .first<{ value: string; email: string }>();
  return row ? { userId: row.value, email: row.email, remember: !token.endsWith(".session") } : null;
}

/**
 * Ends a challenge for the session it was finished with. False, and that session is gone, when the challenge was not there any
 * more: another request finished it, or the user's access was ended meanwhile (`endAccessStatements`).
 */
export async function endChallenge(db: D1Like, token: string, sessionId: string): Promise<boolean> {
  const id = await challengeId(token);
  const [, ended] = await db.batch([
    db.prepare('DELETE FROM "session" WHERE "id" = ? AND NOT EXISTS (SELECT 1 FROM "verification" WHERE "identifier" = ?)').bind(sessionId, id),
    db.prepare('DELETE FROM "verification" WHERE "identifier" = ?').bind(id),
  ]);
  return Number(ended?.meta?.changes ?? 0) > 0;
}
