// Story 16.6: what the vault gives out for a Cloudflare sign-in instead of its access token. The access token ends after a
// while and changes when it is renewed, so nothing but the sender of a request (security/cloudflare-sign-in.ts) ever holds it:
// everything else passes this text along, and the sender puts the current access token in its place.
//
// The text opens nothing outside this Studio's own sender. It is signed with a key made from PX_TOKEN_KEK and ends by itself,
// and where people hand in tokens it is refused (looksLikeSignInStandIn), so one that got out is worth nothing here either.

const PREFIX = "cfsignin.";
/** Longer than one deploy takes; each piece of work asks the vault for a new one. */
const STAND_IN_MS = 60 * 60 * 1000;

function signingKey(kek: string | undefined, use: "sign" | "verify") {
  const secret = kek?.trim();
  if (!secret) throw new Error("Missing required secret PX_TOKEN_KEK");
  return crypto.subtle.importKey("raw", new TextEncoder().encode(`cloudflare-sign-in-stand-in:${secret}`), { name: "HMAC", hash: "SHA-256" }, false, [use]);
}

export async function signInStandIn(tokenRef: string, kek: string | undefined, nowMs = Date.now()): Promise<string> {
  const text = `${tokenRef}.${nowMs + STAND_IN_MS}`;
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", await signingKey(kek, "sign"), new TextEncoder().encode(text)));
  return `${PREFIX}${text}.${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export const looksLikeSignInStandIn = (token: string): boolean => token.trim().startsWith(PREFIX);

/** The sign-in a stand-in names, or null when Studio did not make it or it has ended. */
export async function tokenRefOfStandIn(standIn: string, kek: string | undefined, nowMs = Date.now()): Promise<string | null> {
  const [, tokenRef, endsAt, signature] = /^cfsignin\.([^.]+)\.(\d+)\.([0-9a-f]{64})$/.exec(standIn) ?? [];
  if (!tokenRef || !endsAt || !signature) return null;
  const mac = Uint8Array.from(signature.match(/../g)!, (pair) => Number.parseInt(pair, 16));
  const made = await crypto.subtle.verify("HMAC", await signingKey(kek, "verify"), mac, new TextEncoder().encode(`${tokenRef}.${endsAt}`));
  return made && Number(endsAt) > nowMs ? tokenRef : null;
}
