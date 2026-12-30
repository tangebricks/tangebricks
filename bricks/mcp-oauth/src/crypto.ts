const encoder = new TextEncoder();

/** The name of the brick's own secret; it signs client ids, codes, refresh tokens, consent forms and security stamps. */
export const MCP_OAUTH_SECRET_NAME = "MCP_OAUTH_SECRET";

/** The brick's secret, or null when it is missing or too short to protect anything. */
export function oauthSecret(env: unknown): string | null {
  const value = (env as Record<string, unknown> | undefined)?.[MCP_OAUTH_SECRET_NAME];
  return typeof value === "string" && value.length >= 32 ? value : null;
}

export function base64url(bytes: Uint8Array): string {
  let text = "";
  for (const b of bytes) text += String.fromCharCode(b);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The decoded bytes, or null when `text` is not the one canonical unpadded base64url spelling of them. */
export function fromBase64url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return null;
  try {
    const bytes = Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (ch) => ch.charCodeAt(0));
    return base64url(bytes) === text ? bytes : null;
  } catch {
    return null;
  }
}

export function randomToken(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function sha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
}

export function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(text: string): Promise<string> {
  return hex(await sha256(text));
}

/** What a MAC is for. Each use has its own label, so a value made for one is worthless for another. */
export type MacPurpose = "client" | "code" | "refresh" | "access" | "consent" | "disconnect" | "stamp";

function macKey(secret: string): ReturnType<typeof crypto.subtle.importKey> {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
const macInput = (purpose: MacPurpose, parts: readonly unknown[]) => encoder.encode(`mcp-oauth/v1/${purpose}\n${JSON.stringify(parts)}`);

export async function mac(secret: string, purpose: MacPurpose, parts: readonly unknown[]): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.sign("HMAC", await macKey(secret), macInput(purpose, parts)));
}

/** Compares in constant time (`crypto.subtle.verify`). */
export async function macMatches(secret: string, purpose: MacPurpose, parts: readonly unknown[], given: string): Promise<boolean> {
  const bytes = fromBase64url(given);
  if (!bytes || bytes.length !== 32) return false;
  return crypto.subtle.verify("HMAC", await macKey(secret), bytes, macInput(purpose, parts));
}
