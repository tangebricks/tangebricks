// Story 12.3 (epic R8, architecture AD-8): Studio's VAPID keys, read and checked once.
//
//   VAPID_PUBLIC_KEY   plain var: base64url of the 65-byte uncompressed P-256 point; served to signed-in callers.
//   VAPID_SUBJECT      plain var: the contact the push services see (mailto: or https:).
//   VAPID_PRIVATE_KEY  secret (wrangler secret put): base64url of the 32-byte P-256 scalar d. Never in wrangler.jsonc,
//                      the repo, a response, a log line or the web bundle.
//
// The private key is imported once as a non-extractable signing key, and the pair is proved by one sign and verify, so a
// key that doesn't match its public key is caught here rather than at the first push. Anything missing or wrong turns
// push off (null): the public-key route and subscribe answer 503 PUSH_NOT_CONFIGURED and the rest of the API serves.
// Each bad set of values logs one warning naming only what is wrong, never a key.
//
// Rotation (docs/push-vapid-keys.md): the key id is the first 16 hex characters of sha256(public key). Every
// subscription stores the key id it was made with (12.2). A new pair has a new id: rows with another id can't be pushed
// to with the new key (the sender, 12.7, skips them), and the browser re-subscribes on its next sign-in when the id it
// holds differs (12.6).

/** WebCrypto's key type, named without the DOM lib (studio-api is typed with the Node and Workers globals). */
type SigningKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

export interface VapidConfig {
  publicKey: string;
  keyId: string;
  subject: string;
  /** Non-extractable: the value can't be read back out of it. */
  privateKey: SigningKey;
}

export interface VapidEnv {
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
}

type Problem =
  "not set" | "public key is not a P-256 point" | "private key is malformed" | "private key does not match the public key" | "subject is not mailto: or https:";

const BASE64URL = /^[A-Za-z0-9_-]+$/;

function base64UrlBytes(value: string): Uint8Array | null {
  if (!BASE64URL.test(value)) return null;
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
    return Uint8Array.from(atob(padded), (ch) => ch.charCodeAt(0));
  } catch {
    return null;
  }
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function validSubject(subject: string): boolean {
  if (/^mailto:[^\s@]+@[^\s@]+$/.test(subject)) return true;
  try {
    return new URL(subject).protocol === "https:";
  } catch {
    return false;
  }
}

async function load(publicKey: string, privateKey: string, subject: string): Promise<VapidConfig | Problem> {
  if (!publicKey || !privateKey || !subject) return "not set";
  const point = base64UrlBytes(publicKey);
  if (!point || point.length !== 65 || point[0] !== 0x04) return "public key is not a P-256 point";
  const d = base64UrlBytes(privateKey);
  if (!d || d.length !== 32) return "private key is malformed";
  const x = base64Url(point.slice(1, 33));
  const y = base64Url(point.slice(33, 65));
  let signing: SigningKey;
  let verifying: SigningKey;
  try {
    verifying = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x, y, ext: true }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  } catch {
    return "public key is not a P-256 point";
  }
  try {
    signing = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x, y, d: privateKey }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  } catch {
    // A well-formed 32-byte scalar that won't import with this public point is another pair's key (workerd checks d
    // against x and y on import; the sign-and-verify below catches a runtime that doesn't).
    return "private key does not match the public key";
  }
  const probe = new TextEncoder().encode("tangebricks vapid pair check");
  const algorithm = { name: "ECDSA", hash: "SHA-256" };
  try {
    const signature = await crypto.subtle.sign(algorithm, signing, probe);
    if (!(await crypto.subtle.verify(algorithm, verifying, signature, probe))) return "private key does not match the public key";
  } catch {
    return "private key does not match the public key";
  }
  if (!validSubject(subject)) return "subject is not mailto: or https:";
  return { publicKey, keyId: (await sha256Hex(publicKey)).slice(0, 16), subject, privateKey: signing };
}

// One check per isolate for each set of values, keyed by a digest (the private key itself is never a map key).
const checked = new Map<string, Promise<VapidConfig | null>>();

/** Studio's VAPID keys, checked; null when push is off. Logs one warning per bad set of values, never a key. */
export function vapidConfig(env: VapidEnv): Promise<VapidConfig | null> {
  const publicKey = env.VAPID_PUBLIC_KEY?.trim() ?? "";
  const privateKey = env.VAPID_PRIVATE_KEY?.trim() ?? "";
  const subject = env.VAPID_SUBJECT?.trim() ?? "";
  const cacheKey = sha256Hex(`${publicKey}\n${privateKey}\n${subject}`);
  return cacheKey.then((id) => {
    let found = checked.get(id);
    if (!found) {
      found = load(publicKey, privateKey, subject).then((result) => {
        if (typeof result !== "string") return result;
        const missing = [...(publicKey ? [] : ["VAPID_PUBLIC_KEY"]), ...(privateKey ? [] : ["VAPID_PRIVATE_KEY"]), ...(subject ? [] : ["VAPID_SUBJECT"])];
        console.warn(`Push is off: VAPID ${result === "not set" ? `${missing.join(", ")} not set` : result}.`);
        return null;
      });
      checked.set(id, found);
    }
    return found;
  });
}
