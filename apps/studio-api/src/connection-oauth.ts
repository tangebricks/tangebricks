// Issue #218: what the OAuth sign-in of a connection is made of, moved from index.ts.
import { catalog as shippedCatalog } from "@tangebricks/assembler/catalog";

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function generateRandomBase64Url(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

export async function computePkceS256Challenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return toBase64Url(new Uint8Array(digest));
}

/**
 * An app's OAuth endpoints, from the shipped catalog: an integration's `auth` (type oauth2) or a node pack's
 * `auth.oauth2`. Null when the catalog gives no https authorize and token URL for it: Studio then offers no sign-in, and
 * never sends a user to a made-up URL.
 */
export function getIntegrationOAuthConfig(appSlug: string): {
  authorizationUrl: string;
  tokenUrl: string;
  defaultScopes: string[];
} | null {
  const integration = ((shippedCatalog as { integrations?: Record<string, unknown> }).integrations ?? {})[appSlug] as
    | {
        manifest?: {
          auth?: {
            type?: string;
            authorizeUrl?: string;
            tokenUrl?: string;
            scopes?: string[];
            oauth2?: { authorizeUrl?: string; tokenUrl?: string; scopes?: string[] };
          };
        };
      }
    | undefined;
  const pack = (shippedCatalog.nodePacks ?? {})[appSlug] as
    { manifest?: { auth?: { oauth2?: { authorizationUrl?: string; tokenUrl?: string; scopes?: string[] } } } } | undefined;
  const fromIntegration = integration?.manifest?.auth?.type === "oauth2" ? integration.manifest.auth : undefined;
  const fromPack = pack?.manifest?.auth?.oauth2;
  const authorizationUrl = fromIntegration?.authorizeUrl ?? fromIntegration?.oauth2?.authorizeUrl ?? fromPack?.authorizationUrl;
  const tokenUrl = fromIntegration?.tokenUrl ?? fromIntegration?.oauth2?.tokenUrl ?? fromPack?.tokenUrl;
  const isHttps = (value: string | undefined): value is string => {
    try {
      return Boolean(value) && new URL(value!).protocol === "https:";
    } catch {
      return false;
    }
  };
  if (!isHttps(authorizationUrl) || !isHttps(tokenUrl)) return null;
  return { authorizationUrl, tokenUrl, defaultScopes: fromIntegration?.scopes ?? fromIntegration?.oauth2?.scopes ?? fromPack?.scopes ?? [] };
}

/** Studio's own OAuth callback URL for an app, on the origin the request came to. */
export function studioOAuthCallbackUrl(requestUrl: string, appSlug: string): string {
  return `${new URL(requestUrl).origin}/api/connections/oauth/${encodeURIComponent(appSlug)}/callback`;
}

export const OAUTH_APP_NOT_CONFIGURED = (appSlug: string) => ({
  error: { code: "OAUTH_APP_NOT_CONFIGURED", message: `Studio has no OAuth sign-in for "${appSlug}"` },
});
