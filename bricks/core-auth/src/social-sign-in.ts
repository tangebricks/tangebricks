import { parseStringBoolean, verifyProviderIdToken } from "better-auth/oauth2";
import type { OAuthProvider } from "better-auth/oauth2";
import { apple, microsoft } from "better-auth/social-providers";
import type { D1Like } from "@tangebricks/sdk";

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
  /** Who may sign in: a tenant's id, `organizations`, `consumers`, or `common` (the default: any Microsoft account). */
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
const tenantOf = (env: SocialEnv): string => read(env, "MICROSOFT_TENANT_ID").toLowerCase() || "common";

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

/** The key bytes in a .p8 file's text; null when it is not one. Pasting may lose line breaks or turn them into "\n". */
function pkcs8Of(text: string): Uint8Array<ArrayBuffer> | null {
  const body = /-----BEGIN PRIVATE KEY-----([\s\S]+?)-----END PRIVATE KEY-----/.exec(text.replace(/\\[rn]/g, "\n"))?.[1]?.replace(/\s/g, "");
  if (!body) return null;
  try {
    return Uint8Array.from(atob(body), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

const APPLE = "https://appleid.apple.com";
/** Apple allows six months; a secret made for one request needs minutes. */
const APPLE_SECRET_SECONDS = 5 * 60;

const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

/** Apple's client secret: a short-lived ES256 token signed with the app's own key. Never stored, never logged. */
export async function appleClientSecret(settings: AppleSettings, now = Date.now()): Promise<string> {
  const pkcs8 = pkcs8Of(settings.privateKey);
  // The caught error is dropped: only this text reaches a log.
  const key = pkcs8 && (await crypto.subtle.importKey("pkcs8", pkcs8, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]).catch(() => null));
  if (!key) throw new Error("APPLE_PRIVATE_KEY is not a P-256 private key");
  const iat = Math.floor(now / 1000);
  const encode = (value: unknown) => base64url(new TextEncoder().encode(JSON.stringify(value)));
  const signed = `${encode({ alg: "ES256", kid: settings.keyId })}.${encode({
    iss: settings.teamId,
    iat,
    exp: iat + APPLE_SECRET_SECONDS,
    aud: APPLE,
    sub: settings.clientId,
  })}`;
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(signed));
  return `${signed}.${base64url(new Uint8Array(signature))}`;
}

type Claims = Record<string, unknown>;

/**
 * Whether Microsoft vouches for the `email` claim. That claim is whatever the user's organisation typed in, so on its own
 * it proves nothing. `xms_edov` is Microsoft's statement that the owner of the email's domain is verified; the app
 * registration has to ask for it. `email_verified` is not a claim Microsoft documents, so it is not read.
 */
const microsoftEmailVerified = (claims: Claims): boolean => [true, "true", 1, "1"].includes(claims.xms_edov as string);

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
  const { idToken: _idToken, getUserInfoFromIdToken: _fromIdToken, options: _options, ...rest } = base;
  return {
    ...rest,
    // Without `idToken`, Better Auth refuses a token posted by a client: a leaked one would sign in for as long as it lives.
    options: {},
    requiresIdTokenNonce: true,
    createAuthorizationURL: async (data) => {
      const url = await base.createAuthorizationURL(data);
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

function microsoftProvider(settings: MicrosoftSettings, db: D1Like): OAuthProvider<Claims> {
  // Only what a sign-in needs: no Graph permission, no refresh token, no photo.
  const base = microsoft({
    ...settings,
    disableDefaultScope: true,
    scope: ["openid", "profile", "email"],
    disableProfilePhoto: true,
    prompt: "select_account",
  });
  return checkedProvider(base, db, (claims) => {
    const tid = text(claims.tid).toLowerCase();
    const oid = text(claims.oid).toLowerCase();
    if (!tid || !oid) return null;
    return { accountId: `${tid}.${oid}`, email: text(claims.email), emailVerified: microsoftEmailVerified(claims), name: displayName(claims.name) };
  });
}

function appleProvider(settings: AppleSettings, db: D1Like): OAuthProvider<Claims> {
  const withSecret = (clientSecret: string) => apple({ clientId: settings.clientId, clientSecret });
  const signed = async () => withSecret(await appleClientSecret(settings));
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
    refreshAccessToken: async (refreshToken) => (await signed()).refreshAccessToken!(refreshToken),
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
export const EMAIL_NOT_VERIFIED = "email_not_verified";

/**
 * Better Auth's `validateUserInfo`: Microsoft and Apple may start an account, or join one, only with an email they
 * verified. A user who is already linked signs in by the provider's id, whatever the email says now.
 */
export function refuseUnverifiedEmail(data: { user: { emailVerified?: boolean | null }; source: { action: string; oauth?: { providerId: string } } }) {
  const provider = data.source.oauth?.providerId;
  if ((provider !== "microsoft" && provider !== "apple") || data.source.action === "sign-in" || data.user.emailVerified === true) return;
  return { error: EMAIL_NOT_VERIFIED, errorDescription: "the provider did not confirm this email address" };
}

/** Longer than anything Apple sends. */
const FORM_LIMIT = 16 * 1024;

/**
 * Apple answers with a form its page posts from another site, so the browser leaves this app's SameSite=Lax cookies off,
 * the one that ties the answer to the browser that asked included. This turns the post into a plain visit to the same
 * address, which does carry them. It reads no cookie, checks nothing and changes nothing: all of that happens on the
 * visit, so a forged post is worth no more than a link. The ID token in the form is dropped (the code gets a new one), and
 * of the `user` field only the name goes on.
 */
export async function appleFormToVisit(request: Request): Promise<Response> {
  const body = Number(request.headers.get("content-length") ?? 0) > FORM_LIMIT ? null : new TextDecoder().decode(await request.arrayBuffer());
  if (body === null || body.length > FORM_LIMIT) return Response.json({ error: { code: "VALIDATION_ERROR", message: "invalid callback" } }, { status: 400 });
  const form = new URLSearchParams(body);
  const visit = new URLSearchParams();
  for (const name of ["code", "state", "error"]) {
    const value = form.get(name);
    if (value) visit.set(name, value);
  }
  try {
    const name = (JSON.parse(form.get("user") ?? "null") as { name?: { firstName?: unknown; lastName?: unknown } } | null)?.name;
    if (name) visit.set("user", JSON.stringify({ name: { firstName: displayName(name.firstName), lastName: displayName(name.lastName) } }));
  } catch {
    // No name, then.
  }
  return new Response(null, {
    status: 303,
    headers: { location: `${new URL(request.url).pathname}?${visit}`, "cache-control": "no-store", "referrer-policy": "no-referrer" },
  });
}
