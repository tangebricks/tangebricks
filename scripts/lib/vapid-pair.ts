// Story 12.3: a VAPID key pair (RFC 8292) in the spellings Studio reads, made with WebCrypto (no dependency). The
// public key is base64url of the 65-byte uncompressed P-256 point (VAPID_PUBLIC_KEY, a plain var); the private key is
// base64url of the 32-byte scalar d (VAPID_PRIVATE_KEY, a secret). Used by scripts/vapid-keys.ts (a pair per temporary
// deploy, or the owner's real pair), the e2e backend and the studio-api tests (a pair per run): no private key value is
// ever committed.

export interface VapidPair {
  publicKey: string;
  privateKey: string;
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function generateVapidPair(): Promise<VapidPair> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const raw = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  if (!jwk.d) throw new Error("the generated private key has no d");
  return { publicKey: base64Url(raw), privateKey: jwk.d };
}
