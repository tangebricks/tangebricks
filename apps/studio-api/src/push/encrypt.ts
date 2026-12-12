// Story 12.7 (architecture AD-8): Web Push message encryption, RFC 8291 (aes128gcm, RFC 8188), on WebCrypto only.
//
// Studio's own code, not a library: the common web-push library needs Node's crypto and https, and the Workers ports
// are small unaudited packages. WebCrypto does every primitive (ECDH P-256, HKDF-SHA-256, AES-128-GCM); this file is
// only the RFC's framing, and it is checked against RFC 8291's worked example (Section 5, Appendix A) byte for byte.
//
// For each message: a fresh ECDH key pair and a fresh 16-byte salt; the shared secret with the browser's p256dh key and
// its 16-byte auth secret give the content key and nonce; the body is one record:
//
//   salt (16) | record size (4, 4096) | key id length (1, 65) | the server's public key (65) | AES-GCM(plaintext | 0x02)

type CryptoKeyLike = Awaited<ReturnType<typeof crypto.subtle.importKey>>;
/** Bytes on a plain ArrayBuffer, as WebCrypto and fetch take them. */
export type PushBytes = Uint8Array<ArrayBuffer>;

const RECORD_SIZE = 4096;
/** One record: the plaintext, its delimiter and the 16-byte tag fit in RECORD_SIZE. */
const PUSH_PLAINTEXT_MAX = RECORD_SIZE - 17;

const encoder = new TextEncoder();
const utf8 = (text: string): PushBytes => new Uint8Array(encoder.encode(text));

function base64UrlBytes(value: string): PushBytes | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
    return Uint8Array.from(atob(padded), (ch) => ch.charCodeAt(0));
  } catch {
    return null;
  }
}

function concat(...parts: PushBytes[]): PushBytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

async function hkdf(salt: PushBytes, ikm: PushBytes, info: PushBytes, bytes: number): Promise<PushBytes> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bytes * 8));
}

/** The application server's key pair for one message. Tests pass the RFC's fixed pair; otherwise a fresh one. */
export interface PushServerKeys {
  privateKey: CryptoKeyLike;
  /** The 65-byte uncompressed point. */
  publicKey: PushBytes;
}

async function freshServerKeys(): Promise<PushServerKeys> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as {
    privateKey: CryptoKeyLike;
    publicKey: CryptoKeyLike;
  };
  return { privateKey: pair.privateKey, publicKey: new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer) };
}

export interface PushSubscriptionKeys {
  /** base64url of the browser's 65-byte P-256 public key. */
  p256dh: string;
  /** base64url of the browser's 16-byte auth secret. */
  auth: string;
}

/**
 * The aes128gcm body for `plaintext` to the browser holding `keys`. Throws when the keys are malformed or the plaintext
 * is too long for one record. `fixed` is for the RFC example test only (a known key pair and salt).
 */
export async function encryptPushMessage(
  keys: PushSubscriptionKeys,
  plaintext: PushBytes,
  fixed?: { server: PushServerKeys; salt: PushBytes },
): Promise<PushBytes> {
  const uaPublic = base64UrlBytes(keys.p256dh);
  const authSecret = base64UrlBytes(keys.auth);
  if (!uaPublic || uaPublic.length !== 65 || uaPublic[0] !== 0x04) throw new Error("push keys: p256dh is not a P-256 point");
  if (!authSecret || authSecret.length !== 16) throw new Error("push keys: auth is not 16 bytes");
  if (plaintext.length > PUSH_PLAINTEXT_MAX) throw new Error("push message too long");

  const server = fixed?.server ?? (await freshServerKeys());
  const salt = fixed?.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, server.privateKey, 256));

  // RFC 8291 section 3.4: IKM = HKDF(auth secret, ECDH secret, "WebPush: info" 0x00 | ua_public | as_public, 32).
  const keyInfo = concat(utf8("WebPush: info\0"), uaPublic, server.publicKey);
  const ikm = await hkdf(authSecret, ecdhSecret, keyInfo, 32);
  // RFC 8188 section 2.2 and 2.3: the content key and the nonce from the salt.
  const cek = await hkdf(salt, ikm, utf8("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, utf8("Content-Encoding: nonce\0"), 12);

  const aesKey = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  // One record, so it is the last: the delimiter is 0x02 and no padding is added.
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aesKey, concat(plaintext, Uint8Array.of(2))));

  const header = new Uint8Array(16 + 4 + 1);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE);
  header[20] = server.publicKey.length;
  return concat(header, server.publicKey, sealed);
}
