import type { OAuthProvider } from "better-auth/oauth2";

// Story 14.21: what an app keeps of the tokens GitHub and Google hand out, and what a sign-in asks them for.

/**
 * The providers whose API the app calls for its users. A provider named here has its access and refresh token stored,
 * encrypted with BETTER_AUTH_SECRET; one that is not has none stored. An ID token is never stored.
 */
export interface ProviderTokenOptions {
  github?: {
    /** Scopes to ask for beside those of a sign-in. */
    scopes?: string[];
  };
  google?: {
    scopes?: string[];
    /** Also ask for a refresh token, so the API works after the first hour. Google then asks for consent at each sign-in. */
    offline?: boolean;
  };
}

const kept = (tokens: ProviderTokenOptions, providerId: unknown): boolean =>
  (providerId === "github" || providerId === "google") && Boolean(tokens[providerId]);

/** The scopes the app asks for, as Better Auth's provider settings take them. */
export const askedOf = (tokens: ProviderTokenOptions, provider: "github" | "google") => ({
  ...(tokens[provider]?.scopes ? { scope: tokens[provider].scopes } : {}),
  ...(provider === "google" && tokens.google?.offline ? { accessType: "offline" as const, prompt: "consent" as const } : {}),
});

/**
 * An account row before it is written, without the tokens the app does not keep. Kept are only those the provider itself gave
 * this app, at the callback: one that a client posts next to an ID token is not checked by anyone, so it is left out and a
 * stored one stays. An update that names no provider is the refresh of a kept token, or a password change.
 */
export function withoutTokens(account: { providerId?: unknown }, tokens: ProviderTokenOptions, path: string | undefined) {
  if (account.providerId === undefined) return { data: { idToken: null } };
  if (!kept(tokens, account.providerId)) {
    return { data: { idToken: null, accessToken: null, refreshToken: null, accessTokenExpiresAt: null, refreshTokenExpiresAt: null } };
  }
  if (path?.startsWith("/callback/")) return { data: { idToken: null } };
  return { data: { idToken: null, accessToken: undefined, refreshToken: undefined, accessTokenExpiresAt: undefined, refreshTokenExpiresAt: undefined } };
}

/** What a client may add to the address of a sign-in: how the provider's page looks, never what it asks for. */
const PAGE_PARAMS = new Set(["prompt", "hd", "hl", "login", "allow_signup"]);

/** A provider that asks for the app's own scopes, whatever the client that starts the sign-in adds. */
export function withOwnScopes(provider: OAuthProvider): OAuthProvider {
  // Google gives a refresh token only after the consent page.
  const ownPrompt = (provider.options as { accessType?: string } | undefined)?.accessType === "offline";
  return {
    ...provider,
    createAuthorizationURL: (data) =>
      provider.createAuthorizationURL({
        ...data,
        scopes: undefined,
        additionalParams: Object.fromEntries(
          Object.entries(data.additionalParams ?? {}).filter(([name]) => PAGE_PARAMS.has(name) && !(ownPrompt && name === "prompt")),
        ),
      }),
  };
}

/** Better Auth's endpoints that hand a provider's token to the browser, or need a stored one. Not offered. */
export const PROVIDER_TOKEN_PATHS = ["/get-access-token", "/refresh-token", "/account-info"];
