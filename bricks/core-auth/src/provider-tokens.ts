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
 * An account row before it is written, without the tokens the app does not keep. An update that does not name its provider
 * is the refresh of a kept token, or a password change.
 */
export function withoutTokens(account: { providerId?: unknown }, tokens: ProviderTokenOptions) {
  const keeps = account.providerId === undefined ? Boolean(tokens.github ?? tokens.google) : kept(tokens, account.providerId);
  return { data: { idToken: null, ...(keeps ? {} : { accessToken: null, refreshToken: null, accessTokenExpiresAt: null, refreshTokenExpiresAt: null }) } };
}

/** What a client may add to the address of a sign-in: how the provider's page looks, never what it asks for. */
const PAGE_PARAMS = new Set(["prompt", "hd", "hl", "login", "allow_signup"]);

/** A provider that asks for the app's own scopes, whatever the client that starts the sign-in adds. */
export function withOwnScopes(provider: OAuthProvider): OAuthProvider {
  return {
    ...provider,
    createAuthorizationURL: (data) =>
      provider.createAuthorizationURL({
        ...data,
        scopes: undefined,
        additionalParams: Object.fromEntries(Object.entries(data.additionalParams ?? {}).filter(([name]) => PAGE_PARAMS.has(name))),
      }),
  };
}

/** Better Auth's endpoints that hand a provider's token to the browser, or need a stored one. Not offered. */
export const PROVIDER_TOKEN_PATHS = ["/get-access-token", "/refresh-token", "/account-info"];
