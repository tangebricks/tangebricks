// Story 14.8: time-based one-time codes (RFC 6238: HMAC-SHA-1, 30-second steps, 6 digits), what every authenticator app
// supports, on Web Crypto.

const TOTP_STEP_SECONDS = 30;
const TOTP_DIGITS = 6;
const SECRET_BYTES = 20;
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(bytes: Uint8Array): string {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(buffer >>> bits) & 31];
    }
    buffer &= (1 << bits) - 1;
  }
  return bits > 0 ? out + BASE32[(buffer << (5 - bits)) & 31] : out;
}

export function base32Decode(text: string): Uint8Array<ArrayBuffer> {
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const ch of text) {
    const value = BASE32.indexOf(ch);
    if (value < 0) throw new Error("not base32");
    buffer = (buffer << 5) | value;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >>> bits) & 255);
    }
    buffer &= (1 << bits) - 1;
  }
  return new Uint8Array(out);
}

/** A new secret (160 bits), as the base32 text an authenticator app takes. */
export function newTotpSecret(): string {
  return base32Encode(crypto.getRandomValues(new Uint8Array(SECRET_BYTES)));
}

/** The step a moment is in. */
export function totpStep(nowMs: number): number {
  return Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);
}

async function codeAt(key: Parameters<typeof crypto.subtle.sign>[1], step: number): Promise<string> {
  const counter = new DataView(new ArrayBuffer(8));
  counter.setBigUint64(0, BigInt(step));
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, counter.buffer));
  const offset = mac[mac.length - 1]! & 15;
  const value = new DataView(mac.buffer).getUint32(offset) & 0x7fffffff;
  return String(value % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, "0");
}

const importKey = (secret: string) => crypto.subtle.importKey("raw", base32Decode(secret), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);

/** The code of one step. */
export async function totpCode(secret: string, step: number): Promise<string> {
  return codeAt(await importKey(secret), step);
}

/**
 * The step `code` belongs to: the current one, or the one before or after it (a clock a little off), and only a step after
 * `lastUsedStep`. Null when it is none of them.
 */
export async function matchTotp(secret: string, code: string, lastUsedStep: number, nowMs: number): Promise<number | null> {
  const key = await importKey(secret);
  const now = totpStep(nowMs);
  let match: number | null = null;
  for (const step of [now - 1, now, now + 1]) {
    if (step > lastUsedStep && (await codeAt(key, step)) === code) match ??= step;
  }
  return match;
}

/** The `otpauth://` address an authenticator app reads from a QR code. */
export function otpauthUrl(secret: string, issuer: string, account: string): string {
  const query = `secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_STEP_SECONDS}`;
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?${query}`;
}
