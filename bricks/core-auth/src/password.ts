/**
 * Story 6.10: versioned password hashes.
 *
 * A new hash records its algorithm and parameters, so the parameters can change later without locking anyone out:
 *
 *   v2$scrypt$ln=13,r=8,p=10$<salt: 32 hex>$<key: 64 hex>
 *
 * (`ln` is log2 of scrypt's N.) A hash with no version prefix is Better Auth's default format (`<salt>:<key>`, scrypt
 * N=16384, r=16, p=1, a 64-byte key, the salt's hex text used as the salt) and still verifies with those parameters.
 * `verifyPasswordHash` says when a hash that verified is not in the current format, so the caller can store a new one
 * (core-auth does it on sign-in, see `createBetterAuth`).
 *
 * The parser is strict: anything that is not exactly one of the two formats, or whose parameters are outside the limits
 * below, does not verify. It never throws, so a malformed stored hash is a failed sign-in and never a 500, and a stored
 * hash cannot make scrypt use more memory or time than the limits allow.
 *
 * Nothing here logs, and no error message carries a password or a hash.
 */
import { scrypt } from "node:crypto";

export interface ScryptParams {
  /** log2 of N (CPU and memory cost). */
  ln: number;
  /** Block size. */
  r: number;
  /** Parallelism (sequential in workerd: CPU cost only). */
  p: number;
}

/**
 * The parameters every new hash uses: one of OWASP's equivalent scrypt minimums (N=2^13, r=8, p=10, 8 MiB). The CPU time
 * each candidate took is in the README (measured with `pnpm auth:hash-bench`). Changing this is safe: older hashes still
 * verify and are rehashed on the next sign-in.
 */
export const CURRENT_SCRYPT: Readonly<ScryptParams> = Object.freeze({ ln: 13, r: 8, p: 10 });

/** Better Auth's default parameters, used only to verify a hash with no version prefix. */
const LEGACY_SCRYPT = { N: 16384, r: 16, p: 1, keyBytes: 64 } as const;

/** Limits a stored v2 hash must stay within: scrypt memory (128 * N * r bytes) and work (N * r * p). */
export const SCRYPT_LIMITS = Object.freeze({
  minLn: 10,
  maxLn: 16,
  maxR: 16,
  maxP: 16,
  maxMemoryBytes: 32 * 1024 * 1024,
  maxWork: 2 ** 20,
});

const SALT_BYTES = 16;
const KEY_BYTES = 32;

const LEGACY_FORMAT = /^([0-9a-f]{32}):([0-9a-f]{128})$/;
const V2_FORMAT = /^v2\$scrypt\$ln=([1-9][0-9]?),r=([1-9][0-9]?),p=([1-9][0-9]?)\$([0-9a-f]{32})\$([0-9a-f]{64})$/;

export type ParsedPasswordHash =
  { version: "legacy"; salt: string; key: Uint8Array } | { version: "v2"; params: ScryptParams; salt: Uint8Array; key: Uint8Array };

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/** True when the parameters are within SCRYPT_LIMITS (checked before any scrypt runs on a stored hash). */
export function scryptParamsWithinLimits(params: ScryptParams): boolean {
  const { ln, r, p } = params;
  if (!Number.isInteger(ln) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
  if (ln < SCRYPT_LIMITS.minLn || ln > SCRYPT_LIMITS.maxLn || r < 1 || r > SCRYPT_LIMITS.maxR || p < 1 || p > SCRYPT_LIMITS.maxP) return false;
  const n = 2 ** ln;
  return 128 * n * r <= SCRYPT_LIMITS.maxMemoryBytes && n * r * p <= SCRYPT_LIMITS.maxWork;
}

/** Parses a stored hash, or null when it is not exactly one of the known formats or its parameters are out of limits. */
export function parsePasswordHash(stored: unknown): ParsedPasswordHash | null {
  if (typeof stored !== "string") return null;
  const legacy = LEGACY_FORMAT.exec(stored);
  if (legacy) return { version: "legacy", salt: legacy[1]!, key: hexToBytes(legacy[2]!) };
  const v2 = V2_FORMAT.exec(stored);
  if (!v2) return null;
  const params = { ln: Number(v2[1]), r: Number(v2[2]), p: Number(v2[3]) };
  if (!scryptParamsWithinLimits(params)) return null;
  return { version: "v2", params, salt: hexToBytes(v2[4]!), key: hexToBytes(v2[5]!) };
}

/** Compares two byte strings in time that depends only on their lengths (never on where they differ). */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/**
 * The scrypt work (N * r * p) this isolate has spent, summed. Tests read it to check that every failed verification costs
 * the same work, whichever path it took (the work factor, not the wall clock, is what makes the time).
 */
export const scryptWorkMeter = { total: 0 };

/** The work one current hash costs. Every failed verification spends exactly this much (see `padToCurrentWork`). */
const CURRENT_WORK = 2 ** CURRENT_SCRYPT.ln * CURRENT_SCRYPT.r * CURRENT_SCRYPT.p;
const LEGACY_WORK = LEGACY_SCRYPT.N * LEGACY_SCRYPT.r * LEGACY_SCRYPT.p;

function scryptKey(password: string, salt: string | Uint8Array, n: number, r: number, p: number, keyBytes: number): Promise<Uint8Array> {
  scryptWorkMeter.total += n * r * p;
  return new Promise((resolve, reject) => {
    scrypt(password.normalize("NFKC"), salt, keyBytes, { N: n, r, p, maxmem: 2 * 128 * n * r }, (error: Error | null, key: Buffer) => {
      if (error) reject(new Error("scrypt failed"));
      else resolve(new Uint8Array(key.buffer, key.byteOffset, key.byteLength));
    });
  });
}

/**
 * Hashes a password in the current format, with a new salt. Only a renewal of the stored format passes the old hash: it keeps
 * that one's salt (16 random bytes in both formats), so that what rests on the password can tell a renewal from a change.
 */
export async function hashPassword(password: string, renewed?: string): Promise<string> {
  const old = renewed === undefined ? null : parsePasswordHash(renewed);
  const salt = !old ? crypto.getRandomValues(new Uint8Array(SALT_BYTES)) : typeof old.salt === "string" ? hexToBytes(old.salt) : old.salt;
  const { ln, r, p } = CURRENT_SCRYPT;
  const key = await scryptKey(password, salt, 2 ** ln, r, p, KEY_BYTES);
  return `v2$scrypt$ln=${ln},r=${r},p=${p}$${bytesToHex(salt)}$${bytesToHex(key)}`;
}

export interface PasswordVerification {
  /** The password matches the stored hash. */
  ok: boolean;
  /** It matched, and the stored hash is not in the current format (legacy, or older parameters): store a new one. */
  needsRehash: boolean;
}

const FAILED: PasswordVerification = Object.freeze({ ok: false, needsRehash: false });
/** The throwaway scrypt's salt: its output is discarded, so a fixed one is fine. */
const PAD_SALT = new Uint8Array(SALT_BYTES);

/**
 * After a failed verification that spent `spent` work, spends the rest of one current hash's work on a throwaway scrypt
 * (current N, the r and p that make up the difference), so a failure on a legacy or older hash takes as long as one on
 * a current hash, or on an unknown email (where Better Auth hashes once). Never throws.
 */
async function padToCurrentWork(password: string, spent: number): Promise<void> {
  const missing = CURRENT_WORK - spent;
  if (missing <= 0) return;
  const n = 2 ** CURRENT_SCRYPT.ln;
  // The current r when it divides the gap exactly (a legacy hash: p=6), else r=1 for a finer step (within 2^ln of exact).
  const r = missing % (n * CURRENT_SCRYPT.r) === 0 ? CURRENT_SCRYPT.r : 1;
  const p = Math.ceil(missing / (n * r));
  try {
    await scryptKey(password, PAD_SALT, n, r, p, KEY_BYTES);
  } catch {
    // Only timing is at stake; the verification has already failed.
  }
}

/**
 * Verifies a password against a stored hash of either format. Never throws: anything malformed is `{ ok: false }`.
 * Every failure spends one current hash's work (a malformed hash hashes the password once, a cheaper legacy or older hash
 * is padded), so a failure's timing does not say which format the account's hash is in or whether it is malformed.
 */
export async function verifyPasswordHash(stored: unknown, password: string): Promise<PasswordVerification> {
  if (typeof password !== "string") return FAILED;
  const parsed = parsePasswordHash(stored);
  if (!parsed) {
    await padToCurrentWork(password, 0);
    return FAILED;
  }
  let spent = 0;
  try {
    if (parsed.version === "legacy") {
      // Better Auth's format uses the salt's hex text itself as the salt.
      spent = LEGACY_WORK;
      const key = await scryptKey(password, parsed.salt, LEGACY_SCRYPT.N, LEGACY_SCRYPT.r, LEGACY_SCRYPT.p, LEGACY_SCRYPT.keyBytes);
      const ok = constantTimeEqual(key, parsed.key);
      if (!ok) await padToCurrentWork(password, spent);
      return { ok, needsRehash: ok };
    }
    const { ln, r, p } = parsed.params;
    spent = 2 ** ln * r * p;
    const key = await scryptKey(password, parsed.salt, 2 ** ln, r, p, parsed.key.length);
    const ok = constantTimeEqual(key, parsed.key);
    if (!ok) await padToCurrentWork(password, spent);
    const current = ln === CURRENT_SCRYPT.ln && r === CURRENT_SCRYPT.r && p === CURRENT_SCRYPT.p;
    return { ok, needsRehash: ok && !current };
  } catch {
    await padToCurrentWork(password, spent);
    return FAILED;
  }
}
