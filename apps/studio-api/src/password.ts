// Story 16.9: a new password for somebody who forgot theirs, and changing it while signed in.
//
// A forgotten password goes the way a sign-up goes: a code by email, not a link. Nothing secret stands in an address or a
// browser's history, a mail scanner that opens links uses nothing up, and the email needs no address of this Studio in it.
//
// The code belongs to one request, the account, its address AND its present password (the owner of the code, `resetKey`). So it
// ends by itself when any of these changes, and a stranger, who has a request of their own, can't use up its five tries. The new password, and the end of everything that rests on the old one, are one D1 batch.
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { hashPassword } from "better-auth/crypto";
import { effectiveRateLimit, hitRateLimit, rateLimitStorageKey } from "@tangebricks/sdk";
import type { D1Like, D1Statement, RateLimitRule, hashedSessionDatabase } from "@tangebricks/sdk";
import { recordStudioAuditLog } from "./auth.ts";
import type { StudioApiEnv } from "./blueprint-do.ts";
import { canSendEmail, deleteExpired, makeCode, sendCode, sendEmail, useCode } from "./sign-up-controls.ts";
import type { SignUpSettings } from "./sign-up-controls.ts";
import { closeProjectSockets } from "./socket-access.ts";
import { TOKENS_MADE_BY, contactOf } from "./suspensions.ts";
import { personSuspendedSql } from "./suspension-sql.ts";

const CHANGE_RATE_LIMIT = { bucket: "change-password", limit: 10, windowSeconds: 3600, key: "user" } satisfies RateLimitRule;

/** For /api/auth/methods: whether the sign-in page can offer a new password, and whom to ask where it can't. */
export const passwordHelp = (env: SignUpSettings) => {
  const contact = contactOf(env);
  return canSendEmail(env) ? { passwordReset: true } : contact ? { contact } : {};
};

interface Known {
  id: string;
  email: string;
  confirmed: number;
  suspended: number;
  /** The row that holds the password, and its hash. Null: they sign in another way. */
  account: string | null;
  password: string | null;
}

/** `email` in small letters, as Better Auth keeps it. */
const personWith = (db: D1Like, email: string): Promise<Known | null> =>
  db
    .prepare(
      `SELECT u."id" AS id, u."email" AS email, u."emailVerified" IN (1, '1', 'true') AS confirmed, ${personSuspendedSql('u."id"')} AS suspended,
         a."id" AS account, a."password" AS password
       FROM "user" u LEFT JOIN "account" a ON a."userId" = u."id" AND a."providerId" = 'credential' AND a."password" IS NOT NULL
       WHERE u."email" = ? LIMIT 1`,
    )
    .bind(email)
    .first<Known>();

/** Whose code it is. A sign-up code and one that confirms an address have other owners, so none works in place of another. */
const resetKey = (request: string, email: string, person: Known | null): string =>
  JSON.stringify(["new password", request, email, person?.id ?? "", person?.password ?? ""]);

const NOT_YOU = "If it was not you, there is nothing to do.";

/** One request for a new password. Who gets what is only ever said by email, so only the owner of the address reads it. */
export async function answerForgotten(env: StudioApiEnv, email: string, request: string): Promise<void> {
  await deleteExpired(env.STUDIO_DB);
  const person = await personWith(env.STUDIO_DB, email);
  const key = resetKey(request, email, person);
  const asked = "Someone asked for a new password in Tangebricks Studio for this address.";
  if (person && !person.suspended && person.password) {
    const first = person.confirmed
      ? ""
      : "\n\nThis address was never confirmed, so somebody else may have made the account. A new password therefore also ends its agent tokens, its other ways to sign in and the invitations it sent.";
    return sendCode(env, email, key, { subject: "Your code for a new Studio password", more: first });
  }
  // The same work as for a code that is sent, so a wrong guess takes as long for every address.
  await makeCode(env, key);
  // Nothing is sent to an address without an account: a stranger could have Studio write to anybody. The page says what it can mean.
  if (!person) return;
  const contact = contactOf(env);
  const text = person.suspended
    ? `${asked} Your account is suspended by the people who run this Studio, so its password can't be changed now.${contact ? ` To ask about it: ${contact}` : ""}`
    : `${asked} Your account has no password: sign in with GitHub, as you did before.`;
  await sendEmail(env, email, "Your Tangebricks Studio account", `${text}\n\n${NOT_YOU}`);
}

const CHANGED =
  "The password of your Tangebricks Studio account was changed. Every other browser that was signed in is signed out, and notifications on your devices are off until you turn them on again.";
const LOOK_AROUND =
  "Agent tokens go on working. If somebody else was in your account, also look at the page of each organization: end agent tokens you don't know, and check its members and its connections.";
const tellChanged = (env: StudioApiEnv, email: string, tokensEnded: boolean) =>
  sendEmail(
    env,
    email,
    "Your Tangebricks Studio password was changed",
    `${CHANGED}\n\n${
      tokensEnded
        ? "Your address was not confirmed before, so the account's agent tokens, its other ways to sign in and the invitations it sent were ended too. If you did not make this account yourself, check the members and connections of its organizations."
        : LOOK_AROUND
    }\n\nIf you did not change it, open the sign-in page of Studio and choose "Forgot your password?" at once.${contactOf(env) ? ` You can also ask: ${contactOf(env)}` : ""}`,
  );

/**
 * Sets the new password when `code` is right. False for everything else, without saying why. Everything after the first
 * statement asks for the new hash, which nobody else can have written: with the first one refused, nothing happens.
 */
export async function setForgotten(
  env: StudioApiEnv,
  input: { requestId: string; email: string; code: string; newPassword: string; request: Request },
): Promise<(() => Promise<void>) | false> {
  const db = env.STUDIO_DB;
  const person = await personWith(db, input.email);
  if (!(await useCode(env, resetKey(input.requestId, input.email, person), input.code)) || !person?.password) return false;
  const hash = await hashPassword(input.newPassword);
  const { id } = person;
  const now = new Date().toISOString();
  /** ?1 the person, ?2 the new hash. */
  const isSet = `AND EXISTS (SELECT 1 FROM "account" WHERE "userId" = ?1 AND "password" = ?2)`;
  const then = (sql: string, end = ""): D1Statement => db.prepare(`${sql} ${isSet}${end}`).bind(id, hash);
  /** ?3 the time. */
  const thenAt = (sql: string): D1Statement => db.prepare(`${sql} ${isSet}`).bind(id, hash, now);
  /** An address that was never confirmed: whoever made the account may be somebody else, and keeps nothing. */
  const unconfirmed = `EXISTS (SELECT 1 FROM "user" WHERE "id" = ?1 AND "emailVerified" NOT IN (1, '1', 'true'))`;
  const results = await db.batch([
    // The time is the database's own, so that a link written after this (dropLateLink) can be compared with it.
    db
      .prepare(
        `UPDATE "account" SET "password" = ?2, "updatedAt" = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE "id" = ?3 AND "password" = ?4
           AND EXISTS (SELECT 1 FROM "user" WHERE "id" = ?1 AND "email" = ?5) AND NOT ${personSuspendedSql("?1")}`,
      )
      .bind(id, hash, person.account, person.password, input.email),
    thenAt(`UPDATE studio_mcp_tokens SET revoked_at = ?3 WHERE revoked_at IS NULL AND (user_id = ?1 OR id IN (${TOKENS_MADE_BY})) AND ${unconfirmed}`),
    thenAt(`UPDATE studio_org_invites SET status = 'cancelled', responded_at = ?3 WHERE status = 'pending' AND invited_by = ?1 AND ${unconfirmed}`),
    then(`DELETE FROM "account" WHERE "userId" = ?1 AND "providerId" <> 'credential' AND ${unconfirmed}`),
    ...endedWithPassword.map((sql) => then(sql)),
    then(`DELETE FROM "session" WHERE "userId" = ?1`, ' RETURNING "id"'),
    thenAt(`UPDATE "user" SET "emailVerified" = 1, "updatedAt" = ?3 WHERE "id" = ?1 AND "emailVerified" NOT IN (1, '1', 'true')`),
  ]);
  if (!results[0]?.meta.changes) return false;
  const sessionIds = idsOf(results.at(-2));
  return async () => {
    // Each on its own: one that fails must not keep the person from hearing of the change.
    await tellChanged(env, person.email, !person.confirmed);
    const tokens = person.confirmed ? [] : await endedTokens(db, id, now);
    const done = await Promise.allSettled([
      closeSockets(env, id, { sessionIds, tokenIds: tokens.map((token) => token.id) }),
      ...tokens.map((token) =>
        recordStudioAuditLog(db, {
          orgId: token.org_id,
          actorType: "human",
          actorId: id,
          action: "org.mcp_token.revoke",
          status: "succeeded",
          targetRef: token.id,
          details: { tokenId: token.id, reason: "password_reset" },
          request: input.request,
        }),
      ),
    ]);
    for (const step of done)
      if (step.status === "rejected") console.error("after a new password:", step.reason instanceof Error ? step.reason.name : "unknown error");
  };
}

/** What a browser that was signed in leaves behind besides its session: notifications, and sign-ins it has begun. */
const endedWithPassword = [
  "DELETE FROM studio_push_sends WHERE subscription_id IN (SELECT id FROM studio_push_subscriptions WHERE user_id = ?1)",
  "DELETE FROM studio_push_subscriptions WHERE user_id = ?1",
  "DELETE FROM cloudflare_sign_ins WHERE user_id = ?1",
  "DELETE FROM studio_oauth_states WHERE created_by = ?1",
  `DELETE FROM "verification" WHERE instr("value", ?1) > 0`,
];

const endedTokens = async (db: D1Like, userId: string, at: string) =>
  (
    await db
      .prepare(`SELECT id, org_id FROM studio_mcp_tokens WHERE revoked_at = ?2 AND (user_id = ?1 OR id IN (${TOKENS_MADE_BY}))`)
      .bind(userId, at)
      .all<{ id: string; org_id: string }>()
  ).results ?? [];

const idsOf = (result: { results?: unknown[] } | undefined): string[] => ((result?.results ?? []) as Array<{ id: string }>).map((row) => row.id);

async function closeSockets(env: StudioApiEnv, userId: string, holders: { sessionIds: string[]; tokenIds?: string[] }): Promise<void> {
  if (holders.sessionIds.length + (holders.tokenIds?.length ?? 0) === 0) return;
  const { results } = await env.STUDIO_DB.prepare("SELECT p.project_id FROM projects p JOIN studio_org_members m ON m.org_id = p.org_id WHERE m.user_id = ?")
    .bind(userId)
    .all<{ project_id: string }>();
  await closeProjectSockets(
    env,
    (results ?? []).map((row) => row.project_id),
    holders,
  );
}

const PATHS = { signIn: "/sign-in/email", callback: "/callback/:id", change: "/change-password" };
const on =
  (...paths: string[]) =>
  (ctx: { path?: string }) =>
    paths.includes(ctx.path ?? "");
/** How far the clocks of the Worker and the database may be apart. */
const CLOCKS_APART_MS = 2000;

/**
 * The Better Auth plugin for what goes through its own routes: a change always ends the other sessions, whatever the page sent,
 * and nothing that began before the password changed (a sign-in, a link to GitHub) can be finished after it. One per request.
 */
export function passwordRules(env: StudioApiEnv) {
  const db = env.STUDIO_DB;
  const begun = new Date(Date.now() - CLOCKS_APART_MS).toISOString();
  let checkedAgainst: string | null = null;

  /** A link that was begun by whoever had the account before: the new password took their sign-ins away, so it takes this too. */
  const dropLateLink = async (account: { id: string; userId: string; providerId: string } | null) => {
    // Null: another user has this provider account (provider-sign-in.ts), so nothing was linked.
    if (!account || account.providerId === "credential") return;
    const dropped = await db
      .prepare(
        `DELETE FROM "account" WHERE "id" = ?1 AND EXISTS
           (SELECT 1 FROM "account" p WHERE p."userId" = ?2 AND p."providerId" = 'credential' AND p."updatedAt" > ?3 AND p."updatedAt" <> p."createdAt")`,
      )
      .bind(account.id, account.userId, begun)
      .run();
    if (dropped.meta.changes) throw new APIError("CONFLICT", { code: "PASSWORD_CHANGED", message: "The password was changed meanwhile. Sign in again." });
  };

  return {
    id: "studio-password-rules",
    init: () => ({ options: { databaseHooks: { account: { create: { after: dropLateLink } } } } }),
    hooks: {
      before: [
        {
          matcher: on(PATHS.signIn),
          handler: createAuthMiddleware(async (ctx) => {
            const email = String((ctx.body as { email?: unknown } | undefined)?.email ?? "").toLowerCase();
            checkedAgainst = (await personWith(db, email))?.password ?? null;
          }),
        },
        {
          matcher: on(PATHS.change),
          handler: createAuthMiddleware(async (ctx) => {
            const session = await getSessionFromCtx(ctx);
            if (!session) return; // Better Auth refuses it
            const { limit, windowSeconds } = effectiveRateLimit(CHANGE_RATE_LIMIT, env.PX_RATE_LIMITS);
            const tries = await hitRateLimit(db, await rateLimitStorageKey(CHANGE_RATE_LIMIT.bucket, session.user.id), limit, windowSeconds);
            if (!tries.allowed) throw new APIError(429, { code: "RATE_LIMITED", message: "You tried this many times. Wait an hour, then try again." });
            return { context: { body: { ...(ctx.body as object), revokeOtherSessions: true } } };
          }),
        },
      ],
      after: [
        {
          matcher: on(PATHS.signIn, PATHS.callback),
          handler: createAuthMiddleware(async (ctx) => {
            const made = ctx.context.newSession;
            if (!made) return;
            const stillTheirs =
              ctx.path === PATHS.signIn
                ? db.prepare(`DELETE FROM "session" WHERE "id" = ?1 AND NOT EXISTS (SELECT 1 FROM "account" WHERE "userId" = ?2 AND "password" = ?3)`)
                : db.prepare(`DELETE FROM "session" WHERE "id" = ?1 AND NOT EXISTS (SELECT 1 FROM "account" WHERE "userId" = ?2 AND "providerId" = ?3)`);
            const ground = ctx.path === PATHS.signIn ? checkedAgainst : String((ctx.params as { id?: unknown } | undefined)?.id ?? "");
            const dropped = await stillTheirs.bind(made.session.id, made.user.id, ground).run();
            if (dropped.meta.changes)
              throw new APIError(401, { code: "PASSWORD_CHANGED", message: "The way you signed in was changed at the same moment. Sign in again." });
          }),
        },
        {
          matcher: on(PATHS.change),
          handler: createAuthMiddleware(async (ctx) => {
            const made = ctx.context.newSession;
            if (ctx.context.returned instanceof APIError || !made) return;
            await tellChanged(env, made.user.email, false);
            // Better Auth ends the sessions before it writes the password: one that was made in between goes here. The password is
            // changed already, so a failure is no answer to the person.
            await (async () => {
              const [others] = await db.batch([
                db.prepare(`DELETE FROM "session" WHERE "userId" = ?1 AND "id" <> ?2 RETURNING "id"`).bind(made.user.id, made.session.id),
                ...endedWithPassword.map((sql) => db.prepare(sql).bind(made.user.id)),
              ]);
              await closeSockets(env, made.user.id, { sessionIds: idsOf(others) });
            })().catch((error: unknown) => console.error("after a changed password:", error instanceof Error ? error.name : "unknown error"));
          }),
        },
      ],
    },
  };
}

/**
 * For the end of a route that gives access: true when the session it was asked with is over. A request can begin before a new
 * password and be finished after it, so the session is asked once more when the row is written, and the row goes again.
 */
export const SESSION_OVER = (session: string): string => `NOT EXISTS (SELECT 1 FROM "session" WHERE "id" = ${session})`;

type Database = ReturnType<typeof hashedSessionDatabase>;
type Adapter = ReturnType<Database>;

/**
 * Writes a password only over the one that was there when it was checked. Better Auth reads the password, takes its time to
 * check it, and then writes the new one whatever is there: a change that began before a reset would undo the reset.
 * Wraps the database of ONE request's Better Auth instance.
 */
export function passwordOnce(database: Database): Database {
  return (options) => {
    const seen = new Map<unknown, unknown>();
    const wrap = (inner: Adapter): Adapter => ({
      ...inner,
      findOne: async (query: { model: string }) => {
        const row = (await inner.findOne(query)) as Record<string, unknown> | null;
        if (query.model === "account" && row?.password) seen.set(row.id, row.password);
        return row;
      },
      update: async (input: { model: string; where: Array<{ field: string; value: unknown }>; update: Record<string, unknown> }) => {
        if (input.model !== "account" || !input.update.password) return inner.update(input);
        const id = input.where.find((clause) => clause.field === "id")?.value;
        await inner.updateMany({ ...input, where: [...input.where, { field: "password", value: seen.get(id) ?? "" }] });
        // Asks the row and not a count, which not every driver gives. The new hash has a salt of its own.
        const now = (await inner.findOne({ model: "account", where: [{ field: "id", value: id }] })) as Record<string, unknown> | null;
        if (now?.password !== input.update.password)
          throw new APIError("CONFLICT", { code: "PASSWORD_CHANGED", message: "The password was changed meanwhile. Sign in again." });
        return now;
      },
      transaction: (callback) => inner.transaction((trx) => callback(wrap(trx as Adapter))),
    });
    return wrap(database(options));
  };
}
