// Story 16.7: who may make an account in this Studio, and the two switches of its operators. For a Studio that is run for
// other people: with none of the settings below, and no switch thrown, sign-up works as it does without this file.
//
// Every way to sign up ends in Better Auth creating a "user" row, so the rule is on that row (`signUpGate`): a way that is
// added later is covered too. The password routes also need the emailed code first, before anything says whether the address
// has an account.
import { APIError, createAuthMiddleware } from "better-auth/api";
import { sha256Hex } from "@tangebricks/assembler";
import type { D1Like } from "@tangebricks/sdk";
import { COUNTED_AFTER_DELETION, studioLimits } from "./usage-limits.ts";
import type { UsageLimitSettings } from "./usage-limits.ts";
import { accountSuspended, addressDigest, addressRefused } from "./suspensions.ts";
import type { SuspensionSettings } from "./suspensions.ts";
import { orgSuspendedSql, personSuspendedSql } from "./suspension-sql.ts";
import { TERMS_HEADER, TERMS_REFUSALS, recordAcceptance, termsOfSignUp, termsSettings } from "./terms.ts";
import type { TermsSettings } from "./terms.ts";

export interface SignUpSettings extends UsageLimitSettings, SuspensionSettings, TermsSettings {
  /** "open" (or unset): anyone may sign up. "invite-only": only an invited address may, others join the waiting list. */
  PX_SIGN_UP_MODE?: string;
  /** "required": an address is confirmed before an account is made, and before an older account changes anything. */
  PX_VERIFIED_EMAIL?: string;
  /** Cloudflare Turnstile, the same two names as the core-auth brick and the Try page. Both unset: no bot check. */
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  /** The sender address, on a domain set up for Cloudflare Email Sending, and the Worker's `send_email` binding. */
  PX_EMAIL_FROM?: string;
  EMAIL?: { send(message: { from: string; to: string; subject: string; text: string }): Promise<unknown> };
}
type Env = SignUpSettings & { STUDIO_DB: D1Like; BETTER_AUTH_SECRET?: string; PX_ALLOWED_ORIGINS?: string };

const isSet = (value: string | undefined, ...off: string[]) => !["", ...off].includes(value?.trim().toLowerCase() ?? "");
/** A value that is not known counts as the strict one: a typing mistake must not open a Studio that was meant to be closed. */
export const inviteOnly = (env: SignUpSettings): boolean => isSet(env.PX_SIGN_UP_MODE, "open");
/** Invite-only needs it too: without it, anyone who knows an invited address could sign up with it. */
export const verifiedEmailRequired = (env: SignUpSettings): boolean => inviteOnly(env) || isSet(env.PX_VERIFIED_EMAIL, "off", "false", "no", "0");
const isOn = (value: string | undefined) => Boolean(value?.trim());
/** On when either key is there: with only one of them every check fails, which an operator notices. */
export const botCheckOn = (env: SignUpSettings): boolean => isOn(env.TURNSTILE_SECRET_KEY) || isOn(env.TURNSTILE_SITE_KEY);
export const canSendEmail = (env: SignUpSettings): boolean => isOn(env.PX_EMAIL_FROM) && typeof env.EMAIL?.send === "function";

const BOT_CHECK_ACTION = "studio-sign-up";
const CODE_HEADER = "x-sign-up-code";
const CODE_MINUTES = 15;
const CODE_ATTEMPTS = 5;
/** Better Auth's own limits for a password in Studio. */
export const PASSWORD_LENGTH = { min: 8, max: 128 };
const DAY_MS = 86_400_000;
const WAITING_DAYS = 90;
export const INVITED_DAYS = 30;

export const normalizeEmail = (email: string): string => email.trim().toLowerCase();
const now = (): string => new Date().toISOString();

export const REFUSALS = {
  signUpsStopped: { code: "SIGN_UPS_STOPPED", message: "New accounts are stopped in this Studio for now. People who have an account can still sign in." },
  deploysStopped: {
    code: "DEPLOYS_STOPPED",
    message: "New sandboxes and deploys are stopped in this Studio for now. Apps that are already running keep running. Try again later.",
  },
  botCheck: { code: "BOT_CHECK_FAILED", message: "The bot check did not pass. Do it again and try once more." },
  password: {
    code: "SIGN_UP_PASSWORD_LENGTH",
    message: `Choose a password of ${PASSWORD_LENGTH.min} to ${PASSWORD_LENGTH.max} characters. Your code still works.`,
  },
  code: { code: "SIGN_UP_CODE_WRONG", message: "That code is wrong or no longer works. Check it, or ask for a new one." },
  waiting: { code: "ON_THE_WAITING_LIST", message: "This Studio is open to invited people. Your address is on the waiting list." },
  unverified: { code: "EMAIL_NOT_VERIFIED", message: "Confirm your email address first." },
  noEmail: { code: "SIGN_UP_EMAIL_NOT_SET", message: "This Studio cannot send email yet, so it cannot confirm addresses. Its operator has to set that up." },
} as const;
const refuse = (refusal: { code: string; message: string }): APIError => new APIError(403, refusal);

/** Called directly, Better Auth throws what a hook refuses, where its own routes answer it. */
export function signUpRefusal(error: unknown): Response {
  if (error instanceof APIError) return Response.json(error.body ?? {}, { status: error.statusCode });
  throw error;
}

export type SwitchName = "sign_ups" | "deploys";
export async function isStopped(db: D1Like, name: SwitchName): Promise<boolean> {
  return (await db.prepare("SELECT 1 AS stopped FROM studio_switches WHERE name = ?").bind(name).first()) !== null;
}

/** Asks Cloudflare Turnstile whether this token is a real, unused pass from this Studio's own page. Any doubt is a no. */
export async function passedBotCheck(env: Env, headers: Headers, origin: string): Promise<boolean> {
  const token = headers.get("x-captcha-response");
  if (!token || !env.TURNSTILE_SECRET_KEY) return false;
  try {
    const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: env.TURNSTILE_SECRET_KEY, response: token, remoteip: headers.get("cf-connecting-ip") ?? undefined }),
      signal: AbortSignal.timeout(10_000),
    });
    const answer = (await response.json()) as { success?: unknown; hostname?: unknown; action?: unknown } | null;
    const hosts = [origin, ...(env.PX_ALLOWED_ORIGINS ?? "").split(",").map((o) => o.trim())].filter((o) => URL.canParse(o)).map((o) => new URL(o).hostname);
    return response.ok && answer?.success === true && answer.action === BOT_CHECK_ACTION && hosts.includes(String(answer.hostname));
  } catch {
    return false;
  }
}

/** Keyed with Studio's own secret, so a copy of the table does not say whose code it was, or what it was. */
const digest = (env: Env, ...parts: string[]) => {
  if (!env.BETTER_AUTH_SECRET) throw new Error("Missing required secret BETTER_AUTH_SECRET");
  return sha256Hex(JSON.stringify(["sign-up-code", env.BETTER_AUTH_SECRET, ...parts]));
};

/** Sends an email. A failure is logged by its kind, without the address. */
export async function sendEmail(env: Env, to: string, subject: string, text: string): Promise<boolean> {
  if (!env.EMAIL || !env.PX_EMAIL_FROM) return false;
  try {
    await env.EMAIL.send({ from: env.PX_EMAIL_FROM.trim(), to, subject, text });
    return true;
  } catch (error) {
    const code = String((error as { code?: unknown } | null)?.code ?? "");
    console.error("sign-up email not sent:", /^E_[A-Z0-9_]{1,48}$/.test(code) ? code : "unknown error");
    return false;
  }
}

/** The codes of an account are its own: what a stranger does with the same address at sign-up does not touch them. */
export const accountKey = (userId: string, email: string): string => `account ${userId} ${normalizeEmail(email)}`;

/**
 * Makes a new code for `owner` (an address that signs up, or `accountKey`); the one before it stops working. Also for an address that is not sent one: a wrong guess then
 * does the same work for every address that was asked for, so its time does not tell which of them has a code.
 */
export async function makeCode(env: Env, owner: string): Promise<string> {
  const code = Array.from(crypto.getRandomValues(new Uint32Array(8)), (n) => n % 10).join("");
  await env.STUDIO_DB.prepare(
    `INSERT INTO studio_sign_up_codes (address_hash, code_hash, attempts, expires_at) VALUES (?1, ?2, 0, ?3)
     ON CONFLICT(address_hash) DO UPDATE SET code_hash = ?2, attempts = 0, expires_at = ?3`,
  )
    .bind(await digest(env, owner), await digest(env, owner, code), new Date(Date.now() + CODE_MINUTES * 60_000).toISOString())
    .run();
  return code;
}

export async function sendCode(env: Env, email: string, owner = email, mail: { subject?: string; more?: string } = {}): Promise<void> {
  const code = await makeCode(env, owner);
  const text = `Your code for Tangebricks Studio is ${code}\n\nIt works once, for ${CODE_MINUTES} minutes. If you did not ask for it, ignore this email: nothing happens without the code.${mail.more ?? ""}`;
  await sendEmail(env, email, mail.subject ?? "Your Tangebricks Studio code", text);
}

/** Whether `code` is the one made for `owner`. A guess is counted in the statement that reads the code, and a code works once. */
export async function useCode(env: Env, owner: string, code: string | null | undefined): Promise<boolean> {
  if (!code || !/^\d{8}$/.test(code.trim())) return false;
  const db = env.STUDIO_DB;
  const address = await digest(env, owner);
  const row = await db
    .prepare("UPDATE studio_sign_up_codes SET attempts = attempts + 1 WHERE address_hash = ? AND expires_at > ? AND attempts < ? RETURNING code_hash")
    .bind(address, now(), CODE_ATTEMPTS)
    .first<{ code_hash: string }>();
  const given = await digest(env, owner, code.trim());
  if (row?.code_hash !== given) return false;
  const used = await db.prepare("DELETE FROM studio_sign_up_codes WHERE address_hash = ? AND code_hash = ?").bind(address, given).run();
  return used.meta.changes > 0;
}

/** An operator's invitation, or an open one to an organization from someone who may still give it. */
export async function isInvited(db: D1Like, email: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS invited FROM studio_sign_up_list WHERE email = ?1 AND state = 'invited' AND expires_at > ?2
       UNION ALL
       SELECT 1 FROM studio_org_invites i JOIN studio_org_members m ON m.org_id = i.org_id AND m.user_id = i.invited_by
       WHERE i.email = ?1 AND i.status = 'pending' AND i.expires_at > ?2 AND (m.role = 'owner' OR (m.role = 'admin' AND i.role <> 'owner'))
         AND NOT ${personSuspendedSql("i.invited_by")} AND NOT ${orgSuspendedSql("i.org_id")}
       LIMIT 1`,
    )
    .bind(email, now())
    .first();
  return row !== null;
}

export const inDays = (days: number): string => new Date(Date.now() + days * DAY_MS).toISOString();

/** Asking again keeps the place in the list and starts the time limit again. An invitation stays one. */
export async function joinWaitingList(db: D1Like, email: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO studio_sign_up_list (email, state, created_at, expires_at) VALUES (?1, 'waiting', ?2, ?3)
       ON CONFLICT(email) DO UPDATE SET state = 'waiting', expires_at = ?3 WHERE state = 'waiting' OR expires_at <= ?2`,
    )
    .bind(email, now(), inDays(WAITING_DAYS))
    .run();
}

/** Deletes the addresses and codes whose time is over. They have no effect from that time on, deleted or not. */
export async function deleteExpired(db: D1Like): Promise<void> {
  const sweep = (table: string) => db.prepare(`DELETE FROM ${table} WHERE expires_at <= ?`).bind(now());
  await db.batch([sweep("studio_sign_up_list"), sweep("studio_sign_up_codes")]);
}

export async function hasVerifiedEmail(db: D1Like, userId: string): Promise<boolean> {
  return (await db.prepare(`SELECT 1 AS n FROM "user" WHERE "id" = ? AND "emailVerified" IN (1, '1', 'true')`).bind(userId).first()) !== null;
}

/** For /api/auth/me: says so when this person has to confirm an address first. Nothing is read or added while that is off. */
export async function confirmEmailNote(env: Env, userId: string): Promise<{ confirmEmail?: true }> {
  return verifiedEmailRequired(env) && !(await hasVerifiedEmail(env.STUDIO_DB, userId)) ? { confirmEmail: true } : {};
}

/** For /api/auth/methods: what the sign-up form has to ask for. Nothing is added while the settings are off. */
export const signUpNeeds = (env: SignUpSettings) => ({
  ...(verifiedEmailRequired(env) ? { signUp: inviteOnly(env) ? "invite-only" : "code" } : {}),
  ...(botCheckOn(env) ? { botCheck: { siteKey: env.TURNSTILE_SITE_KEY ?? "", action: BOT_CHECK_ACTION } } : {}),
  ...termsOfSignUp(env),
});

/** The Better Auth plugin that holds the rule. One per request, as Studio's Better Auth instance is. */
export function signUpGate(env: Env, origin: string) {
  const db = env.STUDIO_DB;
  /** The address whose code came with THIS request. */
  let proven: string | null = null;
  const { state: termsState, terms } = termsSettings(env);
  /** The version of the terms that was accepted with THIS request. */
  let accepted: string | null = null;

  const mayCreate = async (user: { email: string; emailVerified?: boolean }) => {
    const email = normalizeEmail(user.email);
    if (verifiedEmailRequired(env) && proven !== email && user.emailVerified !== true) {
      // What Better Auth answers for such an address when it has an account, so the two cannot be told apart.
      throw new APIError(403, { code: "account_not_linked" });
    }
    if (termsState === "wrong") throw refuse(TERMS_REFUSALS.wrong);
    // The switch, and an account of a suspended person that was deleted and is made again, in one read.
    const known = env.BETTER_AUTH_SECRET ? await addressDigest(env, email) : null;
    const no = await db
      .prepare(
        `SELECT 'stopped' AS why FROM studio_switches WHERE name = 'sign_ups'
         UNION ALL SELECT 'suspended' FROM studio_suspensions WHERE kind = 'person' AND address_digest = ? LIMIT 1`,
      )
      .bind(known)
      .first<{ why: string }>();
    if (no) throw refuse(no.why === "stopped" ? REFUSALS.signUpsStopped : addressRefused(env));
    if (!verifiedEmailRequired(env)) return;
    if (inviteOnly(env) && !(await isInvited(db, email))) {
      await joinWaitingList(db, email);
      throw refuse(REFUSALS.waiting);
    }
    return { data: { ...user, emailVerified: true } };
  };

  /** A sign-in with GitHub that was started before a suspension may not be linked during it: it would still work after the undo. */
  const mayLink = async (account: { userId: string; providerId: string }) => {
    if (account.providerId === "credential") return;
    if (
      await db
        .prepare(`SELECT 1 AS n WHERE ${personSuspendedSql("?")}`)
        .bind(account.userId)
        .first()
    )
      throw refuse(accountSuspended(env));
  };

  return {
    id: "studio-sign-up-gate",
    init: () => ({
      options: {
        databaseHooks: {
          user: {
            create: {
              before: mayCreate,
              // The list has no use for the address any more. What an account with this address used, before it was
              // deleted, counts for the new one (person-deletion.ts).
              after: async (user: { id: string; email: string }) => {
                if (studioLimits(env))
                  await db
                    .prepare(`UPDATE studio_limit_uses SET person = ? WHERE kind IN ${COUNTED_AFTER_DELETION} AND person = ?`)
                    .bind(user.id, await addressDigest(env, user.email, "used"))
                    .run();
                if (verifiedEmailRequired(env)) await db.prepare("DELETE FROM studio_sign_up_list WHERE email = ?").bind(normalizeEmail(user.email)).run();
                // The account is there already. Without the row its person is asked at the next visit.
                if (accepted)
                  await recordAcceptance(db, user.id, accepted).catch((error: unknown) =>
                    console.error("accepted terms not recorded:", error instanceof Error ? error.name : "unknown error"),
                  );
              },
            },
          },
          account: { create: { before: mayLink } },
          session: { create: { after: async () => (verifiedEmailRequired(env) ? deleteExpired(db) : undefined) } },
        },
      },
    }),
    hooks: {
      before: [
        {
          matcher: (ctx: { path?: string }) => ctx.path === "/sign-up/email",
          handler: createAuthMiddleware(async (ctx) => {
            const headers = ctx.headers ?? new Headers();
            // First of all: the same for every address, and it uses up no code. The page sends the version it showed.
            if (termsState === "wrong") throw refuse(TERMS_REFUSALS.wrong);
            if (terms && headers.get(TERMS_HEADER) !== terms.version) throw refuse(TERMS_REFUSALS.notAccepted);
            accepted = terms?.version ?? null;
            if (verifiedEmailRequired(env)) {
              // Before Better Auth looks for the address: its answer says whether there is an account.
              const { email: address, password } = (ctx.body ?? {}) as { email?: unknown; password?: unknown };
              const email = normalizeEmail(String(address ?? ""));
              // What would fail anyway may not use up the code.
              if (await isStopped(db, "sign_ups")) throw refuse(REFUSALS.signUpsStopped);
              const length = String(password ?? "").length;
              if (length < PASSWORD_LENGTH.min || length > PASSWORD_LENGTH.max) throw refuse(REFUSALS.password);
              if (!(await useCode(env, email, headers.get(CODE_HEADER)))) throw refuse(REFUSALS.code);
              proven = email;
            } else if (botCheckOn(env) && !(await passedBotCheck(env, headers, origin))) {
              throw refuse(REFUSALS.botCheck);
            }
          }),
        },
      ],
    },
  };
}
