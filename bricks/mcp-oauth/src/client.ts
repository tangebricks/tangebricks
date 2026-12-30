import { base64url, fromBase64url, mac, macMatches } from "./crypto.ts";

// Clients register themselves (RFC 7591) and nothing is stored: the client_id is the registration, signed. So open
// registration cannot fill the database, and nobody can change a redirect address without a new id.

export const MAX_CLIENT_ID_CHARS = 2000;
export const MAX_REDIRECT_URIS = 5;
const MAX_REDIRECT_URI_CHARS = 512;
export const UNNAMED_CLIENT = "An app without a name";

export interface OAuthClient {
  id: string;
  /** What the client calls itself, reduced by `cleanClientName`. Nobody checked it. */
  name: string;
  redirectUris: string[];
}

const ANSWER_PARAMETERS = ["code", "state", "iss", "error"];
const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);

/** True for http on this computer, where a desktop client listens for the answer (RFC 8252). */
export function isLoopbackRedirect(uri: string): boolean {
  const url = new URL(uri);
  return url.protocol === "http:" && LOOPBACK.has(url.hostname);
}

/**
 * Whether the server may ever send a code to this address: https, or http on a loopback host. No other scheme, no user
 * info, no fragment, and only the exact spelling a browser would use, so that what is shown is where the code goes.
 */
export function isAllowedRedirectUri(uri: unknown): uri is string {
  if (typeof uri !== "string" || uri.length > MAX_REDIRECT_URI_CHARS || !/^[\x21-\x7e]+$/.test(uri) || /[\\#"'<>]/.test(uri)) return false;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  // Plain host names (punycode for others) and IPv6 addresses. A browser also takes hosts with characters such as ; or &.
  if (!/^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])$/.test(url.hostname)) return false;
  // The answer adds these itself; an address that has one already could mislead the client.
  if (ANSWER_PARAMETERS.some((name) => url.searchParams.has(name))) return false;
  if (url.protocol !== "https:" && !isLoopbackRedirect(uri)) return false;
  return url.href === uri || (url.pathname === "/" && url.href === uri.replace(/^(https?:\/\/[^/?]+)/, "$1/"));
}

/** The given address equals a registered one; on a loopback host the port may differ, since a client opens any free one. */
export function matchesRedirect(registered: readonly string[], given: string): boolean {
  if (!isAllowedRedirectUri(given)) return false;
  if (registered.includes(given)) return true;
  if (!isLoopbackRedirect(given)) return false;
  const portless = (uri: string) => {
    const url = new URL(uri);
    url.port = "";
    return url.href;
  };
  return registered.some((uri) => isLoopbackRedirect(uri) && portless(uri) === portless(given));
}

/**
 * Letters, digits, spaces and simple punctuation, at most 64 characters: no markup, no direction marks, no address. No
 * brackets either, so that a name cannot add a remark of its own, such as "(verified)", beside the page's.
 */
export function cleanClientName(value: unknown): string {
  if (typeof value !== "string") return UNNAMED_CLIENT;
  const kept = value
    .slice(0, 1000)
    .normalize("NFKC")
    // Letters that show nothing (Hangul fillers) would leave the name empty to the eye.
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .replace(/[^\p{L}\p{N} .,_&'+-]/gu, " ")
    .replace(/ +/g, " ")
    .trim();
  return [...kept].slice(0, 64).join("").trim() || UNNAMED_CLIENT;
}

export async function issueClient(secret: string, name: string, redirectUris: string[], nowMs: number): Promise<OAuthClient> {
  const payload = base64url(new TextEncoder().encode(JSON.stringify({ v: 1, name, redirect_uris: redirectUris, iat: Math.floor(nowMs / 1000) })));
  return { id: `${payload}.${base64url(await mac(secret, "client", [payload]))}`, name, redirectUris };
}

/** The client this id was issued to, or null for an id this app did not sign (or signed with an earlier secret). */
export async function readClient(secret: string, id: unknown): Promise<OAuthClient | null> {
  if (typeof id !== "string" || id.length > MAX_CLIENT_ID_CHARS) return null;
  const [payload, signature, ...rest] = id.split(".");
  if (!payload || !signature || rest.length > 0 || !(await macMatches(secret, "client", [payload], signature))) return null;
  const bytes = fromBase64url(payload);
  if (!bytes) return null;
  const value = JSON.parse(new TextDecoder().decode(bytes)) as { name: string; redirect_uris: string[] };
  return { id, name: value.name, redirectUris: value.redirect_uris };
}
