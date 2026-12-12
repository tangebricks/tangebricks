// Story 12.7 (RFC 8292): the VAPID Authorization header a push service checks.
//
//   Authorization: vapid t=<JWT>, k=<VAPID public key>
//
// The JWT is ES256, signed with the non-extractable private key vapid-config.ts imported (WebCrypto's ECDSA signature
// is already the raw r|s form JWS wants). Its claims are the push service's origin (aud), an expiry 12 hours out (exp;
// RFC 8292 allows at most 24) and Studio's contact (sub). Only the public key and the signature leave Studio.

import type { VapidConfig } from "./vapid-config.ts";

/** How long a JWT is good for (RFC 8292: at most 24 hours). */
const JWT_LIFETIME_SECONDS = 12 * 60 * 60;

const encoder = new TextEncoder();

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const jsonPart = (value: unknown) => base64Url(encoder.encode(JSON.stringify(value)));

/** The Authorization header value for a push to `endpoint`. */
export async function vapidAuthorization(config: VapidConfig, endpoint: string, nowMs: number): Promise<string> {
  const aud = new URL(endpoint).origin;
  const claims = { aud, exp: Math.floor(nowMs / 1000) + JWT_LIFETIME_SECONDS, sub: config.subject };
  const signingInput = `${jsonPart({ typ: "JWT", alg: "ES256" })}.${jsonPart(claims)}`;
  const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, config.privateKey, encoder.encode(signingInput)));
  return `vapid t=${signingInput}.${base64Url(signature)}, k=${config.publicKey}`;
}
