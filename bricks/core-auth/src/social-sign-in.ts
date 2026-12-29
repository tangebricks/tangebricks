import { parseStringBoolean, verifyProviderIdToken } from "better-auth/oauth2";
import type { OAuthProvider } from "better-auth/oauth2";
import { apple, microsoft } from "better-auth/social-providers";
import { getOAuthState } from "better-auth/api";
import type { D1Like } from "@tangebricks/sdk";
import { twoFactorOn } from "./two-factor.ts";

// Sign-in with GitHub, Google, Microsoft and Apple: which are configured, and (story 14.9) what Microsoft and Apple need
// on top of Better Auth's own providers. README, "Setting it up" and "Security trade-offs", has the reasons.

export type SocialProviderName = "github" | "google" | "microsoft" | "apple";

export interface SocialEnv {
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  /** Story 6.17: Google sign-in, configured only when both are set (Worker secrets). */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Story 14.9: Microsoft sign-in, configured only when both are set (Worker secrets). */
  MICROSOFT_CLIENT_ID?: string;
  MICROSOFT_CLIENT_SECRET?: string;
  /** Who may sign in: a tenant's id, `organizations` (the default: any work or school account), `consumers` or `common`. */
  MICROSOFT_TENANT_ID?: string;
  /** Story 14.9: Apple sign-in, configured only when all four are set (Worker secrets). The id is the Services ID. */
  APPLE_CLIENT_ID?: string;
  APPLE_TEAM_ID?: string;
  APPLE_KEY_ID?: string;
  /** The contents of the .p8 key file. The client secret Apple wants is signed with it for each use. */
  APPLE_PRIVATE_KEY?: string;
}

interface ClientCredentials {
  clientId: string;
  clientSecret: string;
}
interface MicrosoftSettings extends ClientCredentials {
  tenantId: string;
}
interface AppleSettings {
  clientId: string;
  teamId: string;
  keyId: string;
  privateKey: string;
}
export interface ConfiguredProviders {
  github?: ClientCredentials;
  google?: ClientCredentials;
  microsoft?: MicrosoftSettings;
  apple?: AppleSettings;
}

const TENANT = /^(common|organizations|consumers|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
/** What a provider's sign-in needs; a provider with only some of them is off. */
const REQUIRED: Record<SocialProviderName, ReadonlyArray<keyof SocialEnv>> = {
  github: ["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"],
  google: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"],
  microsoft: ["MICROSOFT_CLIENT_ID", "MICROSOFT_CLIENT_SECRET"],
  apple: ["APPLE_CLIENT_ID", "APPLE_TEAM_ID", "APPLE_KEY_ID", "APPLE_PRIVATE_KEY"],
};

const read = (env: SocialEnv, name: keyof SocialEnv): string => env[name]?.trim() ?? "";
const tenantOf = (env: SocialEnv): string => read(env, "MICROSOFT_TENANT_ID").toLowerCase() || "organizations";

/** The providers whose settings are all there, by name. */
export function configuredSocialProviders(env: SocialEnv): ConfiguredProviders {
  const has = (name: SocialProviderName) => REQUIRED[name].every((key) => read(env, key));
  const client = (name: "GITHUB" | "GOOGLE" | "MICROSOFT") => ({ clientId: read(env, `${name}_CLIENT_ID`), clientSecret: read(env, `${name}_CLIENT_SECRET`) });
  return {
    ...(has("github") ? { github: client("GITHUB") } : {}),
    ...(has("google") ? { google: client("GOOGLE") } : {}),
    // A tenant that is not one of the accepted forms turns Microsoft off: never a fallback to a wider one.
    ...(has("microsoft") && TENANT.test(tenantOf(env)) ? { microsoft: { ...client("MICROSOFT"), tenantId: tenantOf(env) } } : {}),
    ...(has("apple") && pkcs8Of(read(env, "APPLE_PRIVATE_KEY"))
      ? {
          apple: {
            clientId: read(env, "APPLE_CLIENT_ID"),
            teamId: read(env, "APPLE_TEAM_ID"),
            keyId: read(env, "APPLE_KEY_ID"),
            privateKey: read(env, "APPLE_PRIVATE_KEY"),
          },
        }
      : {}),
  };
}

const reported = new Set<string>();
/** Logs, once per isolate, why a provider with some of its settings is off. Names only, never a value. */
export function reportSocialSetup(env: SocialEnv): void {
  const on = configuredSocialProviders(env);
  for (const name of Object.keys(REQUIRED) as SocialProviderName[]) {
    const missing = REQUIRED[name].filter((key) => !read(env, key));
    if (on[name] || missing.length === REQUIRED[name].length) continue;
    const why = missing.length > 0 ? `${missing.join(", ")} not set` : `${name === "apple" ? "APPLE_PRIVATE_KEY" : "MICROSOFT_TENANT_ID"} has the wrong form`;
    if (reported.has(name + why)) continue;
    reported.add(name + why);
    console.error(`core-auth: ${name} sign-in is off: ${why}`);
  }
}

/** A .p8 file: the key between a first and a last line of dashes and words. */
const P8_FILE = /-+BEGIN PRIVATE KEY-+(.+?)-+END PRIVATE KEY-+/s;

/** The key bytes in a .p8 file's text; null when it is not one. Pasting may lose line breaks or turn them into "\n". */
function pkcs8Of(text: string): Uint8Array<ArrayBuffer> | null {
  const body = P8_FILE.exec(text)?.[1]?.replace(/\\[rn]|\s/g, "");
  if (!body) return null;
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = Uint8Array.from(atob(body), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
  // Whole (one DER sequence as long as it says, 128 to 255 bytes for these keys) and of the curve Apple uses.
  const whole = bytes[0] === 0x30 && bytes[1] === 0x81 && bytes[2] === bytes.length - 3;
  return whole && String.fromCharCode(...bytes).includes(P256_OID) ? bytes : null;
}
const P256_OID = "\x06\x08\x2a\x86\x48\xce\x3d\x03\x01\x07";

const APPLE = "https://appleid.apple.com";
/** Apple allows six months; a secret made for one request needs minutes. */
const APPLE_SECRET_SECONDS = 5 * 60;

const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

/** Apple's client secret: a short-lived ES256 token signed with the app's own key. Never stored, never logged. */
export async function appleClientSecret(registration: AppleSettings, now = Date.now()): Promise<string> {
  const pkcs8 = pkcs8Of(registration.privateKey);
  // The caught error is dropped: only this text reaches a log.
  const key = pkcs8 && (await crypto.subtle.importKey("pkcs8", pkcs8, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]).catch(() => null));
  if (!key) throw new Error("APPLE_PRIVATE_KEY is not a P-256 private key");
  const iat = Math.floor(now / 1000);
  const encode = (value: unknown) => base64url(new TextEncoder().encode(JSON.stringify(value)));
  const signed = `${encode({ alg: "ES256", kid: registration.keyId })}.${encode({
    iss: registration.teamId,
    iat,
    exp: iat + APPLE_SECRET_SECONDS,
    aud: APPLE,
    sub: registration.clientId,
  })}`;
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(signed));
  return `${signed}.${base64url(new Uint8Array(signature))}`;
}

type Claims = Record<string, unknown>;

/**
 * Whether Microsoft vouches for the `email` claim. That claim is whatever the user's organisation typed in, so on its own
 * it proves nothing. `xms_edov` is Microsoft's statement that the owner of the email's domain is verified; the app
 * registration has to ask for it. `email_verified` is not a claim Microsoft documents, so it is not read. A guest's email
 * is from outside the organisation that signs the token in, so where `acct` says guest it is no proof.
 */
const microsoftEmailVerified = (claims: Claims): boolean =>
  [true, "true", 1, "1"].includes(claims.xms_edov as string) && ![1, "1"].includes(claims.acct as string);

const MICROSOFT = "https://login.microsoftonline.com";
const GUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * The key a Microsoft token names, only when Microsoft publishes it for that token's issuer: some of the shared keys sign
 * for personal accounts alone. (Microsoft, "Validate the signing key issuer".)
 */
async function microsoftKey(tenant: string, header: { kid?: string }, token: { payload: unknown }) {
  const res = await fetch(`${MICROSOFT}/${tenant}/discovery/v2.0/keys`, { redirect: "manual" });
  const keys = res.ok ? ((await res.json()) as { keys?: Array<{ kty: string; kid?: string; issuer?: string }> }).keys : undefined;
  const key = keys?.find((one) => one.kid !== undefined && one.kid === header.kid);
  const { tid, iss } = claimsOf(`.${text(token.payload)}`);
  if (!key || typeof tid !== "string" || !GUID.test(tid)) throw new Error("no key for this token");
  if (typeof iss !== "string" || key.issuer?.replace(/\{tenantid\}/i, tid) !== iss) throw new Error("the key is not this issuer's");
  return crypto.subtle.importKey("jwk", key, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** A name to show. For Apple it comes from the browser, unsigned, so it is only ever a label. */
function displayName(value: unknown): string {
  return (
    text(value)
      // oxlint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .slice(0, 120)
      .trim()
  );
}

interface Identity {
  /** The provider's lasting id for the user: what the account is stored and found under. */
  accountId: string;
  email: string;
  emailVerified: boolean;
  name: string;
}

/**
 * A Better Auth provider that identifies users only by an ID token it has checked: signature, issuer, audience, age and
 * the nonce of this sign-in. Better Auth's own callback reads the token without checking it. That is not enough for
 * Microsoft: an organisation can have tokens signed with a key of its own, with claims of its own making, and only the
 * check against Microsoft's shared keys tells those apart.
 */
function checkedProvider<P extends object>(
  base: OAuthProvider<P>,
  db: D1Like,
  identify: (claims: Claims, name: unknown) => Identity | null,
): OAuthProvider<Claims> {
  const verifyConfig = base.idToken;
  const {
    idToken: _idToken,
    getUserInfoFromIdToken: _fromIdToken,
    options: _options,
    // Nothing to refresh: no token is kept (`withoutTokens`).
    refreshAccessToken: _refresh,
    ...rest
  } = base;
  return {
    ...rest,
    // Without `idToken`, Better Auth refuses a token posted by a client: a leaked one would sign in for as long as it lives.
    options: {},
    requiresIdTokenNonce: true,
    createAuthorizationURL: async (data) => {
      // Scopes and parameters a client adds would ask the user for more than a sign-in needs.
      const url = await base.createAuthorizationURL({ ...data, scopes: undefined, additionalParams: undefined });
      if (!data.idTokenNonce) throw new Error("no nonce for this sign-in");
      url.searchParams.set("nonce", data.idTokenNonce);
      return url;
    },
    accountSubject: ({ profile }) => String(profile.accountId),
    getUserInfo: async (tokens) => {
      const { idToken, expectedIdTokenNonce: nonce } = tokens;
      if (!idToken || !nonce || !verifyConfig) return null;
      if (!(await verifyProviderIdToken({ idToken: verifyConfig, options: {} } as OAuthProvider, idToken, nonce))) return null;
      const who = identify(claimsOf(idToken), tokens.user?.name);
      if (!who) return null;
      // A linked user whose token has no email any more is still the same user: Better Auth wants some email to go on.
      const email = who.email || (await linkedEmail(db, base.id, who.accountId));
      return {
        user: { name: who.name, email, emailVerified: who.email !== "" && who.emailVerified },
        data: { accountId: who.accountId },
      };
    },
  };
}

/** The payload of a token that was just verified. */
function claimsOf(token: string): Claims {
  const payload = (token.split(".")[1] ?? "").replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(payload), (char) => char.charCodeAt(0)))) as Claims;
}

async function linkedEmail(db: D1Like, providerId: string, accountId: string): Promise<string | undefined> {
  const row = await db
    .prepare('SELECT u."email" AS "email" FROM "account" a JOIN "user" u ON u."id" = a."userId" WHERE a."providerId" = ? AND a."accountId" = ?')
    .bind(providerId, accountId)
    .first<{ email: string }>();
  return row?.email;
}

function microsoftProvider(registration: MicrosoftSettings, db: D1Like): OAuthProvider<Claims> {
  // Only what a sign-in needs: no Graph permission, no refresh token, no photo.
  const base = microsoft({
    ...registration,
    disableDefaultScope: true,
    scope: ["openid", "profile", "email"],
    disableProfilePhoto: true,
    prompt: "select_account",
  });
  const idToken = {
    ...base.idToken,
    jwks: (header: { kid?: string }, token: { payload: unknown }) => microsoftKey(registration.tenantId, header, token),
  };
  return checkedProvider({ ...base, idToken } as unknown as OAuthProvider, db, (claims) => {
    const tid = text(claims.tid).toLowerCase();
    const oid = text(claims.oid).toLowerCase();
    if (!tid || !oid) return null;
    return { accountId: `${tid}.${oid}`, email: text(claims.email), emailVerified: microsoftEmailVerified(claims), name: displayName(claims.name) };
  });
}

function appleProvider(registration: AppleSettings, db: D1Like): OAuthProvider<Claims> {
  const withSecret = (clientSecret: string) => apple({ clientId: registration.clientId, clientSecret });
  const signed = async () => withSecret(await appleClientSecret(registration));
  // This one builds the address and holds the key rules; it wants a secret to be there but sends none.
  const base = checkedProvider(withSecret("signed-for-each-use"), db, (claims, name) => {
    const sub = text(claims.sub);
    if (!sub) return null;
    const { firstName, lastName } = (name ?? {}) as { firstName?: unknown; lastName?: unknown };
    return {
      accountId: sub,
      email: text(claims.email),
      emailVerified: parseStringBoolean(claims.email_verified) ?? false,
      name: displayName(`${text(firstName)} ${text(lastName)}`),
    };
  });
  return {
    ...base,
    validateAuthorizationCode: async (data) => (await signed()).validateAuthorizationCode(data),
  };
}

/** Adds the configured ones of Microsoft and Apple to a Better Auth instance. */
export function checkedProvidersPlugin(configured: ConfiguredProviders, db: D1Like) {
  const providers = [
    ...(configured.microsoft ? [microsoftProvider(configured.microsoft, db)] : []),
    ...(configured.apple ? [appleProvider(configured.apple, db)] : []),
  ];
  return {
    id: "core-auth-checked-providers",
    init: (ctx: { socialProviders: OAuthProvider[] }) => ({
      context: { socialProviders: [...ctx.socialProviders, ...(providers as unknown as OAuthProvider[])] },
    }),
  };
}

/** What a refused sign-up or link says (`error=` on the page the sign-in returns to). */
const EMAIL_NOT_VERIFIED = "email_not_verified";

/**
 * Better Auth's `validateUserInfo`: Microsoft and Apple may start an account, or join one, only with an email they
 * verified. A user who is already linked signs in by the provider's id, whatever the email says now.
 */
export function refuseUnverifiedEmail(data: { user: { emailVerified?: boolean | null }; source: { action: string; oauth?: { providerId: string } } }) {
  const provider = data.source.oauth?.providerId;
  if (!isChecked(provider) || data.source.action === "sign-in" || data.user.emailVerified === true) return;
  return { error: EMAIL_NOT_VERIFIED, errorDescription: "the provider did not confirm this email address" };
}

const isChecked = (providerId: unknown): boolean => providerId === "microsoft" || providerId === "apple";

/** An account row of Microsoft or Apple without the provider's tokens: a sign-in is all they were for. */
export const withoutTokens = (account: { providerId?: unknown }) =>
  isChecked(account.providerId)
    ? { data: { accessToken: null, refreshToken: null, idToken: null, accessTokenExpiresAt: null, refreshTokenExpiresAt: null } }
    : undefined;

/** What a user with two-factor on is told who signs in with a provider that is not linked yet. */
const LINK_WHILE_SIGNED_IN = "link_while_signed_in";

/**
 * Whether a provider may be added to an existing user. With two-factor on, only by a session of theirs, which has passed
 * the second factor: on a first sign-in with that provider nobody has shown a code yet.
 */
export async function linkRefusal(db: D1Like, userId: string, path: string | undefined) {
  if (path === "/link-social") return undefined;
  const state = path?.startsWith("/callback/") ? await getOAuthState() : null;
  if (state?.link?.userId === userId || !(await twoFactorOn(db, userId))) return undefined;
  return { error: LINK_WHILE_SIGNED_IN, errorDescription: "sign in another way first, then link this provider" };
}

/** Longer than anything Apple sends. */
const FORM_LIMIT = 16 * 1024;

/**
 * Apple answers with a form its page posts from another site, so the browser leaves this app's SameSite=Lax cookies off,
 * the one that ties the answer to the browser that asked included. This turns the post into a plain visit to the same
 * address, which does carry them. It reads no cookie, checks nothing and changes nothing: all of that happens on the
 * visit, so a forged post is worth no more than a link. The ID token in the form is dropped (the code gets a new one), and
 * of the `user` field only the name goes on, in a cookie for the next two minutes: addresses end up in request logs,
 * cookies do not. A forged post can set that cookie too, but Apple's own post always replaces it, and it is only a label.
 */
export async function appleFormToVisit(request: Request): Promise<Response> {
  const body = await boundedText(request);
  if (body === null) return Response.json({ error: { code: "VALIDATION_ERROR", message: "invalid callback" } }, { status: 400 });
  const form = new URLSearchParams(body);
  const visit = new URLSearchParams();
  for (const name of ["code", "state", "error"]) {
    const value = form.get(name);
    if (value) visit.set(name, value);
  }
  let name = "";
  try {
    const sent = (JSON.parse(form.get("user") ?? "null") as { name?: { firstName?: unknown; lastName?: unknown } } | null)?.name;
    if (sent) name = encodeURIComponent(JSON.stringify({ name: { firstName: displayName(sent.firstName), lastName: displayName(sent.lastName) } }));
  } catch {
    // No name, then.
  }
  const { pathname } = new URL(request.url);
  return new Response(null, {
    status: 303,
    headers: {
      location: `${pathname}?${visit}`,
      "set-cookie": appleNameCookie(pathname, name),
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

/** The body as text; null, without reading on, once it is over the limit (a chunked body does not say how long it is). */
export async function boundedText(request: Request, limit = FORM_LIMIT): Promise<string | null> {
  if (Number(request.headers.get("content-length") ?? 0) > limit) return null;
  const reader = request.body?.getReader();
  const decoder = new TextDecoder();
  let read = 0;
  let body = "";
  for (;;) {
    const part = await reader?.read();
    if (!part || part.done) return body + decoder.decode();
    read += part.value.byteLength;
    if (read > limit) {
      await reader?.cancel().catch(() => undefined);
      return null;
    }
    body += decoder.decode(part.value, { stream: true });
  }
}

const APPLE_NAME_COOKIE = "core-auth.apple-name";
/** Sets the name for the visit that follows; an empty one removes it. */
export const appleNameCookie = (path: string, value: string): string =>
  `${APPLE_NAME_COOKIE}=${value}; Path=${path}; Max-Age=${value ? 120 : 0}; HttpOnly; Secure; SameSite=Lax`;

/** The visit as Better Auth reads it: the name from the cookie is its `user` parameter, and one in the address is dropped. */
export function withAppleName(request: Request): Request {
  const url = new URL(request.url);
  url.searchParams.delete("user");
  const value = new RegExp(`(?:^|;\\s*)${APPLE_NAME_COOKIE}=([^;]+)`).exec(request.headers.get("cookie") ?? "")?.[1];
  try {
    if (value) url.searchParams.set("user", decodeURIComponent(value));
  } catch {
    // Not a value this brick wrote.
  }
  return new Request(url, request);
}

/**
 * Better Auth refuses an unverified email with `account_not_linked` when it has an account here and otherwise with this
 * brick's `email_not_verified`. An organisation can put any address in its tokens, so the difference would tell its
 * administrator who has an account. Both leave as the second one, with no description.
 */
export function sameRefusal(location: string, base: string): string {
  const local = location.startsWith("/");
  const kept = local ? location.replace(/^\/+/, "/") : location;
  const url = new URL(kept, base);
  // The page's own address may hold an `error` too, so every one counts, and one is left.
  if (!url.searchParams.getAll("error").some((error) => error === "account_not_linked" || error === EMAIL_NOT_VERIFIED)) return kept;
  url.searchParams.set("error", EMAIL_NOT_VERIFIED);
  url.searchParams.delete("error_description");
  return local ? `${url.pathname.replace(/^\/+/, "/")}${url.search}${url.hash}` : url.href;
}
