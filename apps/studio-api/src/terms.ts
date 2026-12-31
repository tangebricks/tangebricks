// Story 16.9: the terms of a Studio that is run for other people. Its operators give the address of their terms and a version;
// people accept them when they sign up, and once more when the version changes. Studio brings no text of its own. With none of
// the settings below nothing is asked, read or written.
//
// Two places ask. A sign-up with a password is refused without it (`signUpGate`, sign-up-controls.ts), and the row is written
// with the account. Every other account (made with GitHub, made before the setting, accepted an older version) can sign in,
// but changes nothing until its person accepts: `mustAcceptTerms`, in front of every route that changes something.
import { isPlatformOperator } from "@tangebricks/sdk";
import type { D1Like, D1Statement } from "@tangebricks/sdk";

export interface TermsSettings {
  /** The https address of the terms. They are on when this and the version are set. */
  PX_TERMS_URL?: string;
  /** Which terms these are, such as a date. Another value asks everybody once more. */
  PX_TERMS_VERSION?: string;
  /** The https address of the privacy policy. It is shown; nobody has to accept it. */
  PX_PRIVACY_URL?: string;
  /** The least age, in years. The box then says it too. */
  PX_LEAST_AGE?: string;
}
type Env = TermsSettings & { STUDIO_DB: D1Like; PX_PLATFORM_OPERATORS?: string };

export interface Terms {
  url: string;
  version: string;
  leastAge?: number;
  privacyUrl?: string;
}

const setting = (value: string | undefined): string | undefined => value?.trim() || undefined;
const isWebAddress = (value: string): boolean => /^https:\/\//i.test(value) && URL.canParse(value);

/**
 * What the settings say. "wrong": something is set that cannot be used, or half of it is missing. New accounts are refused then,
 * so that nobody gets in without the terms; people who have an account are not asked for what they could not read.
 */
export function termsSettings(env: TermsSettings): { state: "off" | "on" | "wrong"; terms?: Terms; privacyUrl?: string } {
  const [url, version, privacyUrl, age] = [env.PX_TERMS_URL, env.PX_TERMS_VERSION, env.PX_PRIVACY_URL, env.PX_LEAST_AGE].map(setting);
  if (privacyUrl && !isWebAddress(privacyUrl)) return { state: "wrong" };
  const shown = privacyUrl ? { privacyUrl } : {};
  if (!url && !version && !age) return { state: "off", ...shown };
  // The version travels in a header, so it is plain text.
  const usable = url && isWebAddress(url) && version && /^[\w.:+-][\w .:+-]{0,59}$/.test(version) && (!age || /^[1-9]\d?$/.test(age));
  if (!usable) return { state: "wrong", ...shown };
  return { state: "on", ...shown, terms: { url, version, ...(age ? { leastAge: Number(age) } : {}), ...shown } };
}

export const TERMS_HEADER = "x-terms-accepted";
/** What a person may still send without accepting, besides reading. */
export const WITHOUT_TERMS = new RegExp(
  [
    // Accepting, confirming the address, deleting the account, saying no to an invitation. Operators are not asked at all.
    "^POST /api/me/(terms|delete|email/(start|confirm)|invites/[^/]+/decline)/?$",
    // Signing up, in and out, and keeping others out of the account.
    "^POST /api/(sign-up/start|password/(forgot|reset)|auth/(login|logout|signup|sign-in/.+|sign-up/.+|sign-out|callback/.+|change-password|revoke-.+))/?$",
    // Taking away what is theirs, and handing an organization over: some of it stands in the way of deleting the account.
    "^DELETE /api/(orgs/.+|projects/[^/]+)$",
    "^PATCH /api/orgs/[^/]+/members/[^/]+$",
  ].join("|"),
);

export const TERMS_REFUSALS = {
  notAccepted: { code: "TERMS_NOT_ACCEPTED", message: "Accept the terms of this Studio first. If you don't see them, reload the page." },
  wrong: {
    code: "TERMS_NOT_SET_UP",
    message: "This Studio takes no new accounts now: its terms or its privacy policy are not set up right. Its operator has to correct that.",
  },
} as const;

export const termsStatements = (db: D1Like): D1Statement[] => [
  db.prepare(
    "CREATE TABLE IF NOT EXISTS studio_terms_acceptances (user_id TEXT NOT NULL, version TEXT NOT NULL, accepted_at TEXT NOT NULL, PRIMARY KEY (user_id, version))",
  ),
];

/** The first time counts: accepting the same version again changes nothing. */
export async function recordAcceptance(db: D1Like, userId: string, version: string): Promise<void> {
  await db
    .prepare("INSERT OR IGNORE INTO studio_terms_acceptances (user_id, version, accepted_at) VALUES (?, ?, ?)")
    .bind(userId, version, new Date().toISOString())
    .run();
}

/** The terms this person has to accept before they change anything, or null. No query while the setting is off. */
export async function mustAcceptTerms(env: Env, userId: string): Promise<Terms | null> {
  const { terms } = termsSettings(env);
  if (!terms || isPlatformOperator(env, userId)) return null;
  const row = await env.STUDIO_DB.prepare("SELECT 1 AS n FROM studio_terms_acceptances WHERE user_id = ? AND version = ?").bind(userId, terms.version).first();
  return row ? null : terms;
}

/** For /api/auth/me. */
export async function termsNote(env: Env, userId: string): Promise<{ acceptTerms?: Terms }> {
  const terms = await mustAcceptTerms(env, userId);
  return terms ? { acceptTerms: terms } : {};
}

/** For /api/auth/methods: what the sign-in page links, and what a sign-up has to accept. Nothing is added while it is off. */
export function termsOfSignUp(env: TermsSettings): { terms?: Terms; privacyUrl?: string } {
  const { terms, privacyUrl } = termsSettings(env);
  return { ...(terms ? { terms } : {}), ...(privacyUrl ? { privacyUrl } : {}) };
}
