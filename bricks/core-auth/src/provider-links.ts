import { withD1Retry } from "@tangebricks/sdk";
import type { D1Like, TransactionalEmailSender } from "@tangebricks/sdk";
import { boundedText, configuredSocialProviders } from "./social-sign-in.ts";
import type { SocialEnv } from "./social-sign-in.ts";

// Story 14.9: which provider accounts a user keeps, may add and may remove, and where a sign-in may return to.

/** What Better Auth calls a provider whose email is not the account's. */
const OTHER_EMAIL = "email_does_not_match";

/** An error Better Auth passes on as `error=<code>`. */
export interface LinkRefusal {
  code: string;
  message: string;
}

/** Null when `email` is still the user's own. A link can wait at the provider while the user changes their email. */
export async function otherEmailRefusal(db: D1Like, userId: string, email: string | null | undefined): Promise<LinkRefusal | null> {
  const user = await db.prepare('SELECT "email" FROM "user" WHERE "id" = ?').bind(userId).first<{ email: string }>();
  if (user && email && user.email.toLowerCase() === email.toLowerCase()) return null;
  return { code: OTHER_EMAIL, message: "the provider's email is not this account's" };
}

/**
 * Run after a provider account was added. An email change removes the user's provider accounts in a batch after it wrote
 * the email, so one added meanwhile either goes with that batch or sees the new email here, and goes now. An account that
 * could not be checked goes too: the user can link again.
 */
export async function dropLinkOfOtherEmail(db: D1Like, account: { id: string; userId: string }, email: string): Promise<LinkRefusal | null> {
  const drop = db
    .prepare('DELETE FROM "account" WHERE "id" = ? AND NOT EXISTS (SELECT 1 FROM "user" WHERE "id" = ? AND lower("email") = ?)')
    .bind(account.id, account.userId, email.toLowerCase());
  const dropped = await withD1Retry(() => drop.run()).catch(async (error: unknown) => {
    await db.prepare('DELETE FROM "account" WHERE "id" = ?').bind(account.id).run();
    throw error;
  });
  return Number(dropped.meta?.changes ?? 0) > 0 ? { code: OTHER_EMAIL, message: "the provider's email is not this account's" } : null;
}

/** The same for a session a provider's sign-in just made: it goes when no account of that provider is linked any more. */
export async function dropSessionOfRemovedLink(db: D1Like, session: { id: string; userId: string }, providerId: string): Promise<LinkRefusal | null> {
  const drop = db
    .prepare('DELETE FROM "session" WHERE "id" = ? AND NOT EXISTS (SELECT 1 FROM "account" WHERE "userId" = ? AND "providerId" = ?)')
    .bind(session.id, session.userId, providerId);
  const dropped = await withD1Retry(() => drop.run());
  return Number(dropped.meta?.changes ?? 0) > 0 ? { code: "unable_to_link_account", message: "this provider was just removed from the account" } : null;
}

/**
 * Where the browser goes after a link was refused by an error thrown while it was written (Better Auth answers those with
 * JSON); null for anything else. `state` is the OAuth flow's.
 */
export function refusedLinkLocation(returned: unknown, state: Record<string, unknown> | null): string | null {
  const error = returned as { statusCode?: unknown; body?: { code?: unknown } } | null | undefined;
  if (error?.statusCode !== 409 || typeof error.body?.code !== "string" || !state?.link) return null;
  const page = typeof state.errorURL === "string" ? state.errorURL : "/";
  const [address = "/", fragment] = page.split(/#(.*)/s);
  return `${address}${address.includes("?") ? "&" : "?"}error=${encodeURIComponent(error.body.code)}${fragment ? `#${fragment}` : ""}`;
}

/** After an email change: removes every provider account and every link that still waits for the provider's answer. */
export const unlinkStatements = (db: D1Like, userId: string) => [
  db.prepare(`DELETE FROM "account" WHERE "userId" = ? AND "providerId" <> 'credential'`).bind(userId),
  db.prepare(`DELETE FROM "verification" WHERE instr("value", '"link":{') > 0 AND instr("value", ?) > 0`).bind(`"userId":${JSON.stringify(userId)}`),
];

/** Whether mail reaches inboxes. A sender may say (`readiness`, as omnichannel-outbound's does); one that does not is taken to. */
function mailArrives(mailer: TransactionalEmailSender | undefined, env: unknown): boolean {
  const { readiness } = (mailer ?? {}) as { readiness?: (env: unknown) => { delivered: boolean } };
  return Boolean(mailer) && (typeof readiness !== "function" || readiness.call(mailer, env).delivered);
}

/**
 * Whether removing this account leaves the user a way in: another account that signs in on this app, or mail that arrives
 * for a user whose email is proven or who has a passkey. An unknown id is left to Better Auth to refuse.
 */
export async function mayUnlink(
  env: SocialEnv & { DB: D1Like },
  user: { id: string; emailVerified?: boolean | null },
  accountId: unknown,
  options: { mailer?: TransactionalEmailSender | undefined; passwords: boolean },
): Promise<boolean> {
  const rows =
    (
      await env.DB.prepare(`SELECT "id", "providerId", ${SHARED} AS "shared" FROM "account" a WHERE "userId" = ?`)
        .bind(user.id)
        .all<{ id: string; providerId: string; shared: number }>()
    ).results ?? [];
  if (!rows.some((row) => row.id === accountId)) return true;
  const on = signInProviders(env, options.passwords);
  if (rows.some((row) => row.id !== accountId && !row.shared && on.includes(row.providerId))) return true;
  if (!mailArrives(options.mailer, env)) return false;
  return Boolean(user.emailVerified) || Boolean(await env.DB.prepare('SELECT 1 AS "one" FROM "passkey" WHERE "userId" = ? LIMIT 1').bind(user.id).first());
}

/** Whether account `a` is another user's too (migration 0004 leaves those): it signs in to neither. */
const SHARED = `EXISTS (SELECT 1 FROM "account" b WHERE b."providerId" = a."providerId" AND b."accountId" = a."accountId" AND b."userId" <> a."userId")`;

/** The kinds of account that sign in on this app. */
const signInProviders = (env: SocialEnv, passwords: boolean): string[] => [
  ...Object.keys(configuredSocialProviders(env)),
  ...(passwords ? ["credential"] : []),
];

/**
 * Removes an account that `mayUnlink` allowed, in one statement with the check that another one is left. Where mail is the
 * way in, that does not depend on the other accounts and is not asked again.
 */
export async function dropAccountWithAnother(
  env: SocialEnv & { DB: D1Like },
  account: { id: string; userId: string },
  options: { mailer?: TransactionalEmailSender | undefined; passwords: boolean },
): Promise<LinkRefusal | null> {
  const on = signInProviders(env, options.passwords);
  const dropped = await env.DB.prepare(
    `DELETE FROM "account" WHERE "id" = ?1 AND EXISTS (SELECT 1 FROM "account" a WHERE "userId" = ?2 AND "id" <> ?1 AND NOT ${SHARED} AND "providerId" IN (SELECT value FROM json_each(?3)))`,
  )
    .bind(account.id, account.userId, JSON.stringify(on))
    .run();
  if (Number(dropped.meta?.changes ?? 0) > 0) return null;
  const user = await env.DB.prepare('SELECT "id", "emailVerified" FROM "user" WHERE "id" = ?')
    .bind(account.userId)
    .first<{ id: string; emailVerified: number }>();
  if (user && (await mayUnlink(env, { id: user.id, emailVerified: Boolean(user.emailVerified) }, account.id, options))) return null;
  return { code: "FAILED_TO_UNLINK_LAST_ACCOUNT", message: "You can't unlink your last account" };
}

const RETURN_ADDRESSES = ["callbackURL", "errorCallbackURL", "newUserCallbackURL", "redirectTo"];

/** `/.//host` is a path of this app until something writes it out again: then it is `//host`, another site. */
function ambiguous(value: unknown): boolean {
  if (typeof value !== "string" || URL.canParse(value)) return false;
  const base = "https://app.invalid";
  return URL.canParse(value, base) && new URL(value, base).pathname.startsWith("//");
}

/** Far more than any auth request needs. */
const BODY_LIMIT = 64 * 1024;

/** Refuses a request that names a return address, in its query or body, that could be read as another site. */
export async function returnAddressRefusal(request: Request): Promise<{ status: 400 | 413; message: string } | null> {
  const refusal = { status: 400, message: "the path of a return address may not start with //" } as const;
  const query = new URL(request.url).searchParams;
  if (RETURN_ADDRESSES.some((name) => query.getAll(name).some(ambiguous))) return refusal;
  if (request.method === "GET" || request.method === "HEAD") return null;
  const text = await boundedText(request.clone(), BODY_LIMIT);
  if (text === null) return { status: 413, message: "the request is too large" };
  let named: unknown[];
  try {
    const body = JSON.parse(text) as Record<string, unknown> | null;
    named = RETURN_ADDRESSES.map((name) => body?.[name]);
  } catch {
    const form = new URLSearchParams(text);
    named = RETURN_ADDRESSES.flatMap((name) => form.getAll(name));
  }
  return named.some(ambiguous) ? refusal : null;
}
