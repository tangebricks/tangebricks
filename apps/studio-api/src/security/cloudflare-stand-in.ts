// Story 16.6: what the vault gives out for a Cloudflare sign-in instead of its access token. The access token ends after a
// while and changes when it is renewed, so nothing but the sender of a request (security/cloudflare-sign-in.ts) ever holds it:
// everything else passes this text along, and the sender puts the current access token in its place.
//
// It is signed with a key made from PX_TOKEN_KEK. Without that, someone could save the text of another organization's sign-in
// as a "pasted token" and deploy with it.

const PREFIX = "cfsignin.";

async function signatureOf(tokenRef: string, kek: string | undefined): Promise<string> {
  const secret = kek?.trim();
  if (!secret) throw new Error("Missing required secret PX_TOKEN_KEK");
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(`cloudflare-sign-in-stand-in:${secret}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(tokenRef)));
  return [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function signInStandIn(tokenRef: string, kek: string | undefined): Promise<string> {
  return `${PREFIX}${tokenRef}.${await signatureOf(tokenRef, kek)}`;
}

export const looksLikeSignInStandIn = (token: string): boolean => token.startsWith(PREFIX);

/** The sign-in a stand-in names, or null when Studio did not make it. */
export async function tokenRefOfStandIn(standIn: string, kek: string | undefined): Promise<string | null> {
  const [tokenRef, signature] = standIn.slice(PREFIX.length).split(".");
  if (!tokenRef || !signature) return null;
  const expected = await signatureOf(tokenRef, kek);
  if (expected.length !== signature.length) return null;
  let different = 0;
  for (let i = 0; i < expected.length; i += 1) different |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return different === 0 ? tokenRef : null;
}
