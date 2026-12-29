// The proof of work Cloudflare asks for before it makes a temporary account: checkpoint 0 is SHA-256(seed), and each of
// the k checkpoints after it is SHA-256 applied g times to the one before. The answer is all k + 1 checkpoints in base64.
// Written in plain JavaScript because WebCrypto and node:crypto cost far more per small hash (measured: 2 s against 9 and
// 20 s for 2 million hashes in workerd).

/** Cloudflare's documented ceiling for k * g. A challenge above it is refused, not solved. */
const MAX_HASHES = 64_000_000;
/** Each checkpoint is 32 bytes of memory (today k is 1,000), so k has a ceiling of its own. */
const MAX_CHECKPOINTS = 100_000;
/** How many hashes run before other requests to the same Durable Object get a turn (about a quarter of a second). */
const SLICE = 250_000;

export interface Challenge {
  challengeToken: string;
  seed: string;
  k: number;
  g: number;
}

// prettier-ignore
const K = new Int32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Replaces the 8 words of `m` with SHA-256 of them, `times` times over. */
function iterate(m: Int32Array, times: number): void {
  const w = new Int32Array(64);
  for (let t = 0; t < times; t++) {
    w.set(m);
    w[8] = 0x80000000;
    w.fill(0, 9, 15);
    w[15] = 256;
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15]!;
      const y = w[i - 2]!;
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) | 0;
    }
    let a = 0x6a09e667 | 0;
    let b = 0xbb67ae85 | 0;
    let c = 0x3c6ef372 | 0;
    let d = 0xa54ff53a | 0;
    let e = 0x510e527f | 0;
    let f = 0x9b05688c | 0;
    let g = 0x1f83d9ab | 0;
    let h = 0x5be0cd19 | 0;
    for (let i = 0; i < 64; i++) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const t1 = (h + s1 + ((e & f) ^ (~e & g)) + K[i]! + w[i]!) | 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    m[0] = a + 0x6a09e667;
    m[1] = b + 0xbb67ae85;
    m[2] = c + 0x3c6ef372;
    m[3] = d + 0xa54ff53a;
    m[4] = e + 0x510e527f;
    m[5] = f + 0x9b05688c;
    m[6] = g + 0x1f83d9ab;
    m[7] = h + 0x5be0cd19;
  }
}

/** The solution's `checkpoints`, or null when the challenge is not one to solve (malformed, or above the ceiling). */
export async function solve(challenge: Pick<Challenge, "seed" | "k" | "g">): Promise<string | null> {
  const { k, g } = challenge;
  if (!Number.isSafeInteger(k) || !Number.isSafeInteger(g) || k < 1 || g < 1 || k > MAX_CHECKPOINTS || k * g > MAX_HASHES) return null;
  let seed: string;
  try {
    seed = atob(challenge.seed.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return null;
  }
  if (seed.length !== 32) return null;
  const words = new Int32Array(8);
  for (let i = 0; i < 32; i++) words[i >> 2] = (words[i >> 2]! << 8) | seed.charCodeAt(i);
  const out = new DataView(new ArrayBuffer(32 * (k + 1)));
  let sinceYield = 0;
  for (let segment = 0; segment <= k; segment++) {
    for (let left = segment === 0 ? 1 : g; left > 0;) {
      const now = Math.min(left, SLICE - sinceYield);
      iterate(words, now);
      left -= now;
      sinceYield += now;
      if (sinceYield === SLICE) {
        sinceYield = 0;
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
    for (let i = 0; i < 8; i++) out.setInt32(segment * 32 + i * 4, words[i]!);
  }
  const bytes = new Uint8Array(out.buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}
