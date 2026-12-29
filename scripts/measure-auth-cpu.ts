#!/usr/bin/env node
/**
 * scripts/measure-auth-cpu.ts
 *
 * Implements `pnpm auth:cpu-bench` (story 6.17): the time each passwordless sign-in path of core-auth takes inside workerd
 * (Miniflare, the runtime the Workers platform runs), measured the way story 6.10's `auth:hash-bench` measures a
 * password hash. The Worker mounts core-auth as an assembled app does (`sessionMiddleware` on /api/*, `createAuthRoutes`
 * at /api, profile "paid" so the password row can be compared), with a local D1 database and an in-memory mailer.
 * Every outbound call (GitHub, Google, Microsoft, Apple) is answered by a mock in this process: no real network at all.
 *
 * Each timed request is one dispatchFetch; the setup it needs (a code sent, an OAuth start) is a separate request that is
 * not timed. Times are wall time on an otherwise idle machine and include local D1 I/O, which is not CPU time on the
 * platform: they are upper bounds of the CPU each path costs. A no-op request is measured too, as the floor.
 *
 * Usage:
 *   node scripts/measure-auth-cpu.ts [--runs 15]
 */
import { createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { SoftwareAuthenticator } from "../bricks/core-auth/test/support/software-authenticator.ts";
import { totpCode, totpStep } from "../bricks/core-auth/src/totp.ts";
import type { CreationOptionsJSON, RequestOptionsJSON } from "../bricks/core-auth/test/support/software-authenticator.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const runsArg = process.argv.indexOf("--runs");
const RUNS = runsArg > 0 ? Math.max(3, Number(process.argv[runsArg + 1]) || 15) : 15;

const ORIGIN = "http://localhost";
// Fake, test-only values: nothing here is a real credential.
const GOOGLE_CLIENT_ID = "bench-google-client-id.apps.test";
const KID = "bench-key-1";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...(publicKey.export({ format: "jwk" }) as Record<string, string>), kid: KID, alg: "RS256", use: "sig" };
const b64url = (value: string | Buffer) => Buffer.from(value).toString("base64url");

/** An RS256 Google-style ID token for `email`, signed with this run's key. */
const googleIdToken = (email: string, nonce?: string): string =>
  idToken({
    iss: "https://accounts.google.com",
    aud: GOOGLE_CLIENT_ID,
    sub: `google-${email}`,
    email,
    email_verified: true,
    name: "Bench User",
    ...(nonce ? { nonce } : {}),
  });

// Story 14.9: Microsoft and Apple.
const MICROSOFT_CLIENT_ID = "bench-microsoft-client-id";
const APPLE_CLIENT_ID = "test.example.bench";
const TENANT = "11111111-2222-4333-8444-555555555555";
const applePrivateKey = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const microsoftIdToken = (email: string, nonce?: string): string =>
  idToken({
    iss: `https://login.microsoftonline.com/${TENANT}/v2.0`,
    aud: MICROSOFT_CLIENT_ID,
    tid: TENANT,
    oid: randomUUID(),
    sub: email,
    email,
    xms_edov: true,
    name: "Bench User",
    nonce,
  });
const appleIdToken = (email: string, nonce?: string): string =>
  idToken({ iss: "https://appleid.apple.com", aud: APPLE_CLIENT_ID, sub: `apple-${email}`, email, email_verified: "true", nonce });

function idToken(claims: Record<string, unknown>): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", kid: KID, typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat: now, exp: now + 600, ...claims }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${signer.sign(privateKey).toString("base64url")}`;
}

// The OAuth mocks need to know which user the next callback is for (set before each timed callback).
let nextGithubEmail = "";
let nextChecked = { microsoft: "", apple: "" };
let nextGoogle = { email: "", nonce: undefined as string | undefined };

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
function outbound(request: Request): Response {
  const url = new URL(request.url);
  const at = `${url.origin}${url.pathname}`;
  if (at === "https://github.com/login/oauth/access_token") return json({ access_token: "gho_bench", token_type: "bearer", scope: "user:email" });
  if (at === "https://api.github.com/user")
    return json({ id: Math.floor(Math.random() * 1e9), login: "bench", name: "Bench", email: nextGithubEmail, avatar_url: "https://avatars.example/1" });
  if (at === "https://api.github.com/user/emails") return json([{ email: nextGithubEmail, primary: true, verified: true }]);
  if (at === "https://oauth2.googleapis.com/token")
    return json({ access_token: "ya29.bench", token_type: "Bearer", expires_in: 3599, id_token: googleIdToken(nextGoogle.email, nextGoogle.nonce) });
  if (at === "https://login.microsoftonline.com/organizations/oauth2/v2.0/token")
    return json({ access_token: "ms.bench", token_type: "Bearer", expires_in: 3599, id_token: nextChecked.microsoft });
  if (at === "https://appleid.apple.com/auth/token")
    return json({ access_token: "apple.bench", token_type: "Bearer", expires_in: 3599, id_token: nextChecked.apple });
  if (at === "https://login.microsoftonline.com/organizations/discovery/v2.0/keys")
    return json({ keys: [{ ...jwk, issuer: "https://login.microsoftonline.com/{tenantid}/v2.0" }] });
  if (at === "https://appleid.apple.com/auth/keys") return json({ keys: [jwk] });
  if (at === "https://www.googleapis.com/oauth2/v3/certs") return json({ keys: [jwk] });
  throw new Error(`unexpected outbound request to ${at}`);
}

const MIGRATION = readFileSync(new URL("../bricks/core-auth/migrations/0001_core_auth.sql", import.meta.url), "utf8");
// Story 6.18: the passkey table.
const PASSKEY_MIGRATION = readFileSync(new URL("../bricks/core-auth/migrations/0002_passkeys.sql", import.meta.url), "utf8");

// Story 14.8: two-factor sign-in.
const LATER_MIGRATIONS = ["0003_two_factor.sql", "0004_one_account_per_provider_identity.sql"]
  .map((name) => readFileSync(new URL(`../bricks/core-auth/migrations/${name}`, import.meta.url), "utf8"))
  .join("\n");

const ENTRY = `
import { Hono } from "hono";
import { PX_RATE_LIMITS_DDL, applyMigration } from "./packages/sdk/src/index.ts";
import { createAuthRoutes, sessionMiddleware } from "./bricks/core-auth/src/index.ts";
const codes = new Map();
const mailer = {
  async send(_env, email) {
    const code = /\\b(\\d{6})\\b/.exec(email.text)?.[1];
    if (code) codes.set(email.to.toLowerCase(), code);
    return { status: "stored", id: "bench", delivered: false };
  },
};
// The signature check a WebAuthn assertion verify does (ES256 over authenticatorData (37 bytes) || sha256(clientData)).
let passkey = null;
async function passkeyFixture() {
  if (passkey) return passkey;
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const data = new Uint8Array(69);
  crypto.getRandomValues(data);
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, data);
  const raw = await crypto.subtle.exportKey("raw", pair.publicKey);
  passkey = { raw, data, signature };
  return passkey;
}
const app = new Hono();
app.get("/__noop", (c) => c.text("ok"));
app.post("/__setup", async (c) => {
  await applyMigration(c.env.DB, c.env.MIGRATION_SQL);
  await applyMigration(c.env.DB, c.env.PASSKEY_MIGRATION_SQL);
  await applyMigration(c.env.DB, c.env.LATER_MIGRATIONS_SQL);
  await applyMigration(c.env.DB, PX_RATE_LIMITS_DDL);
  await passkeyFixture();
  return c.text("ok");
});
app.get("/__otp", (c) => c.text(codes.get((c.req.query("email") ?? "").toLowerCase()) ?? ""));
app.get("/__passkey", async (c) => {
  const f = await passkeyFixture();
  const key = await crypto.subtle.importKey("raw", f.raw, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, f.signature, f.data);
  return c.text(ok ? "ok" : "bad", ok ? 200 : 500);
});
app.use("/api/*", sessionMiddleware);
app.route("/api", createAuthRoutes({ sessionDuration: 86400, authProfile: "paid", mailer }));
// I/O accounting: how many D1 calls and outbound fetches this request made (one request at a time, so module counters
// are exact). The clock inside workerd only moves at I/O, so the Worker cannot time its own waits; the bench instead
// counts them here and subtracts a calibrated cost per call. On the platform, waiting is not CPU.
let d1Calls = 0;
let fetchCalls = 0;
const timed = (promise) => {
  d1Calls += 1;
  return promise;
};
function wrapStatement(statement) {
  return {
    bind: (...args) => wrapStatement(statement.bind(...args)),
    first: (...args) => timed(statement.first(...args)),
    all: (...args) => timed(statement.all(...args)),
    run: (...args) => timed(statement.run(...args)),
    raw: (...args) => timed(statement.raw(...args)),
    unwrap: () => statement,
  };
}
function wrapDb(db) {
  return {
    prepare: (sql) => wrapStatement(db.prepare(sql)),
    batch: (statements) => timed(db.batch(statements.map((s) => (s && s.unwrap ? s.unwrap() : s)))),
    exec: (sql) => timed(db.exec(sql)),
    dump: () => timed(db.dump()),
  };
}
const realFetch = globalThis.fetch;
globalThis.fetch = (...args) => {
  fetchCalls += 1;
  return realFetch(...args);
};
// Calibration: n trivial D1 reads, or n mocked outbound fetches, in one request.
app.get("/__d1", async (c) => {
  for (let i = 0; i < Number(c.req.query("n")); i++) await c.env.DB.prepare("SELECT 1 AS one").first();
  return c.text("ok");
});
app.get("/__fetch", async (c) => {
  for (let i = 0; i < Number(c.req.query("n")); i++) await (await fetch("https://www.googleapis.com/oauth2/v3/certs")).text();
  return c.text("ok");
});
export default {
  async fetch(request, env, ctx) {
    d1Calls = 0;
    fetchCalls = 0;
    const res = await app.fetch(request, { ...env, DB: wrapDb(env.DB) }, ctx);
    const body = await res.arrayBuffer();
    const headers = new Headers(res.headers);
    headers.set("x-bench-io", d1Calls + "," + fetchCalls);
    return new Response(body, { status: res.status, headers });
  },
};
`;

const bundled = await build({
  stdin: { contents: ENTRY, resolveDir: repoRoot, loader: "ts", sourcefile: "auth-cpu-bench-entry.ts" },
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  conditions: ["workerd", "worker", "browser"],
  mainFields: ["module", "main"],
  external: ["cloudflare:*", "node:*"],
  write: false,
  logLevel: "silent",
});

const mf = new Miniflare(
  convertV4MiniflareOptions({
    name: "auth-cpu-bench",
    modules: true,
    script: bundled.outputFiles[0]!.text,
    compatibilityDate: "2026-10-01",
    compatibilityFlags: ["nodejs_compat"],
    d1Databases: ["DB"],
    bindings: {
      MIGRATION_SQL: MIGRATION,
      PASSKEY_MIGRATION_SQL: PASSKEY_MIGRATION,
      LATER_MIGRATIONS_SQL: LATER_MIGRATIONS,
      BETTER_AUTH_SECRET: "test-only-bench-secret-0123456789abcdef0123",
      PX_ALLOWED_ORIGINS: ORIGIN,
      GITHUB_CLIENT_ID: "bench-github-client-id",
      GITHUB_CLIENT_SECRET: "bench-github-client-secret",
      GOOGLE_CLIENT_ID,
      GOOGLE_CLIENT_SECRET: "bench-google-client-secret",
      MICROSOFT_CLIENT_ID,
      MICROSOFT_CLIENT_SECRET: "bench-microsoft-client-secret",
      APPLE_CLIENT_ID,
      APPLE_TEAM_ID: "BENCHTEAM1",
      APPLE_KEY_ID: "BENCHKEY01",
      APPLE_PRIVATE_KEY: applePrivateKey,
    },
    outboundService: outbound,
  } as never),
);
await mf.ready;

interface Reply {
  status: number;
  text: string;
  headers: Headers;
}
let clientCounter = 0;
const nextClientIp = () => {
  clientCounter += 1;
  return `10.${(clientCounter >> 16) & 255}.${(clientCounter >> 8) & 255}.${clientCounter & 255}`;
};
/** The D1 calls and outbound fetches the last request reported. */
let lastIo = { d1: 0, fetches: 0 };
async function send(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const res = await mf.dispatchFetch(`${ORIGIN}${path}`, {
    method,
    redirect: "manual",
    // A fresh client address per request: Better Auth's own per-address limiter stays on (as deployed) but never trips.
    headers: { origin: ORIGIN, "cf-connecting-ip": nextClientIp(), ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const [d1 = "0", fetches = "0"] = (res.headers.get("x-bench-io") ?? "0,0").split(",");
  lastIo = { d1: Number(d1), fetches: Number(fetches) };
  return { status: res.status, text: await res.text(), headers: res.headers as unknown as Headers };
}
function expectStatus(label: string, reply: Reply, ...allowed: number[]): void {
  if (!allowed.includes(reply.status)) throw new Error(`${label}: expected ${allowed.join(" or ")}, got ${reply.status}: ${reply.text.slice(0, 300)}`);
}
const freshEmail = () => `bench-${randomUUID().slice(0, 12)}@example.test`;
/** The cookies a reply set, as one Cookie header (the session and the passkey challenge). */
const cookiesOf = (reply: Reply, previous = "") => {
  const jar = new Map(previous ? previous.split("; ").map((p) => [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)] as [string, string]) : []);
  for (const line of reply.headers.getSetCookie?.() ?? []) {
    const pair = line.split(";")[0]!;
    const at = pair.indexOf("=");
    if (pair.slice(at + 1)) jar.set(pair.slice(0, at), pair.slice(at + 1));
    else jar.delete(pair.slice(0, at));
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
};
/** Story 6.18: a new user signed in by code, with a fresh session cookie, and a software authenticator. */
async function passkeyUser(): Promise<{ cookie: string; authenticator: SoftwareAuthenticator }> {
  const email = freshEmail();
  const signedIn = await send("POST", "/api/auth/sign-in/email-otp", { email, otp: await codeFor(email) });
  expectStatus("sign up by code (setup)", signedIn, 200);
  return { cookie: cookiesOf(signedIn), authenticator: new SoftwareAuthenticator() };
}
/** Story 6.18: a user with a registered passkey, signed out (no session cookie). */
async function userWithPasskey(): Promise<SoftwareAuthenticator> {
  const { cookie, authenticator } = await passkeyUser();
  const options = await send("GET", "/api/auth/passkey/generate-register-options", undefined, { cookie });
  expectStatus("register options (setup)", options, 200);
  const response = await authenticator.create(JSON.parse(options.text) as CreationOptionsJSON, ORIGIN);
  expectStatus("register (setup)", await send("POST", "/api/auth/passkey/verify-registration", { response }, { cookie: cookiesOf(options, cookie) }), 200);
  return authenticator;
}
/** Story 14.8: a new user with two-factor on; the recovery codes, and the next app code (the enabling one is used up). */
async function userWithTwoFactor(): Promise<{ email: string; recoveryCodes: string[]; nextCode: string }> {
  const email = freshEmail();
  const signedIn = await send("POST", "/api/auth/sign-in/email-otp", { email, otp: await codeFor(email) });
  expectStatus("sign up by code (setup)", signedIn, 200);
  const cookie = cookiesOf(signedIn);
  const setup = await send("POST", "/api/auth/two-factor/setup", undefined, { cookie });
  expectStatus("two-factor set-up (setup)", setup, 200);
  const { secret } = JSON.parse(setup.text) as { secret: string };
  const step = totpStep(Date.now());
  const on = await send("POST", "/api/auth/two-factor/enable", { code: await totpCode(secret, step) }, { cookie });
  expectStatus("two-factor enable (setup)", on, 200);
  const { recoveryCodes } = JSON.parse(on.text) as { recoveryCodes: string[] };
  return { email, recoveryCodes, nextCode: await totpCode(secret, step + 1) };
}
async function challengeFor(email: string): Promise<string> {
  const reply = await send("POST", "/api/auth/sign-in/email-otp", { email, otp: await codeFor(email) });
  expectStatus("first step (setup)", reply, 403);
  return (JSON.parse(reply.text) as { twoFactor: { challenge: string } }).twoFactor.challenge;
}
async function codeFor(email: string): Promise<string> {
  expectStatus("send code (setup)", await send("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" }), 200);
  const code = (await send("GET", `/__otp?email=${encodeURIComponent(email)}`)).text;
  if (!/^\d{6}$/.test(code)) throw new Error(`no code mailed to ${email}`);
  return code;
}
async function verifiedUser(): Promise<string> {
  const email = freshEmail();
  expectStatus("sign up by code (setup)", await send("POST", "/api/auth/sign-in/email-otp", { email, otp: await codeFor(email) }), 200);
  return email;
}
async function oauthStart(provider: "github" | "google" | "microsoft" | "apple") {
  const start = await send("POST", "/api/auth/sign-in/social", { provider, callbackURL: `${ORIGIN}/` });
  expectStatus(`${provider} start (setup)`, start, 200);
  const url = new URL((JSON.parse(start.text) as { url: string }).url);
  const cookie = (start.headers.getSetCookie?.() ?? []).map((line) => line.split(";")[0]!).join("; ");
  return { state: url.searchParams.get("state") ?? "", nonce: url.searchParams.get("nonce") ?? undefined, cookie };
}

/** Story 14.9: a new user's callback from Microsoft or Apple: the ID token's signature and claims are checked. */
async function checkedCallback(provider: "microsoft" | "apple") {
  const { state, nonce, cookie } = await oauthStart(provider);
  nextChecked = { ...nextChecked, [provider]: (provider === "microsoft" ? microsoftIdToken : appleIdToken)(freshEmail(), nonce) };
  return async () => {
    const reply = await send("GET", `/api/auth/callback/${provider}?code=bench-code&state=${encodeURIComponent(state)}`, undefined, { cookie });
    expectStatus(`${provider} callback`, reply, 302);
    if (reply.headers.get("location") !== `${ORIGIN}/`) throw new Error(`${provider} callback: redirected to ${reply.headers.get("location")}`);
  };
}

/** One candidate: `prepare` runs untimed before each run and returns the timed request. */
interface Candidate {
  label: string;
  prepare: () => Promise<() => Promise<void>>;
}
const timedRequest =
  (label: string, method: string, path: string, body: unknown, statuses: number[], headers: Record<string, string> = {}) =>
  async () => {
    expectStatus(label, await send(method, path, body, headers), ...statuses);
  };

const CANDIDATES: Candidate[] = [
  { label: "no-op request (floor)", prepare: async () => timedRequest("noop", "GET", "/__noop", undefined, [200]) },
  {
    label: "email code: send (new address)",
    prepare: async () => timedRequest("otp send", "POST", "/api/auth/email-otp/send-verification-otp", { email: freshEmail(), type: "sign-in" }, [200]),
  },
  {
    label: "email code: verify + sign-up (new user)",
    prepare: async () => {
      const email = freshEmail();
      const otp = await codeFor(email);
      return timedRequest("otp sign-up", "POST", "/api/auth/sign-in/email-otp", { email, otp, name: "Bench" }, [200]);
    },
  },
  {
    label: "email code: verify + sign-in (existing user)",
    prepare: async () => {
      const email = await verifiedUser();
      const otp = await codeFor(email);
      return timedRequest("otp sign-in", "POST", "/api/auth/sign-in/email-otp", { email, otp }, [200]);
    },
  },
  {
    label: "GitHub OAuth callback (mocked GitHub)",
    prepare: async () => {
      const { state, cookie } = await oauthStart("github");
      return async () => {
        nextGithubEmail = freshEmail();
        const reply = await send("GET", `/api/auth/callback/github?code=bench-code&state=${encodeURIComponent(state)}`, undefined, { cookie });
        expectStatus("github callback", reply, 302);
        if (reply.headers.get("location") !== `${ORIGIN}/`) throw new Error(`github callback: redirected to ${reply.headers.get("location")}`);
      };
    },
  },
  {
    label: "Google OAuth callback (mocked Google, id_token decoded)",
    prepare: async () => {
      const { state, nonce, cookie } = await oauthStart("google");
      return async () => {
        nextGoogle = { email: freshEmail(), nonce };
        const reply = await send("GET", `/api/auth/callback/google?code=bench-code&state=${encodeURIComponent(state)}`, undefined, { cookie });
        expectStatus("google callback", reply, 302);
        if (reply.headers.get("location") !== `${ORIGIN}/`) throw new Error(`google callback: redirected to ${reply.headers.get("location")}`);
      };
    },
  },
  {
    label: "Google ID-token sign-in (RS256 signature verified)",
    prepare: async () =>
      timedRequest("google id token", "POST", "/api/auth/sign-in/social", { provider: "google", idToken: { token: googleIdToken(freshEmail()) } }, [200]),
  },
  { label: "Microsoft OAuth callback (mocked, id_token verified)", prepare: () => checkedCallback("microsoft") },
  { label: "Apple OAuth callback (mocked, secret signed, verified)", prepare: () => checkedCallback("apple") },
  {
    label: "passkey assertion signature check only (ES256)",
    prepare: async () => timedRequest("passkey verify", "GET", "/__passkey", undefined, [200]),
  },
  {
    label: "passkey: register (verify attestation, store)",
    prepare: async () => {
      const { cookie, authenticator } = await passkeyUser();
      const options = await send("GET", "/api/auth/passkey/generate-register-options", undefined, { cookie });
      expectStatus("register options (setup)", options, 200);
      const response = await authenticator.create(JSON.parse(options.text) as CreationOptionsJSON, ORIGIN);
      return timedRequest("passkey register", "POST", "/api/auth/passkey/verify-registration", { response }, [200], { cookie: cookiesOf(options, cookie) });
    },
  },
  {
    label: "passkey: sign-in (verify assertion, new session)",
    prepare: async () => {
      const authenticator = await userWithPasskey();
      const options = await send("GET", "/api/auth/passkey/generate-authenticate-options");
      expectStatus("sign-in options (setup)", options, 200);
      const response = await authenticator.get(JSON.parse(options.text) as RequestOptionsJSON, ORIGIN);
      return timedRequest("passkey sign-in", "POST", "/api/auth/passkey/verify-authentication", { response }, [200], { cookie: cookiesOf(options) });
    },
  },
  {
    label: "two-factor: email code, first step (challenge)",
    prepare: async () => {
      const { email } = await userWithTwoFactor();
      return timedRequest("first step", "POST", "/api/auth/sign-in/email-otp", { email, otp: await codeFor(email) }, [403]);
    },
  },
  {
    label: "two-factor: second step, app code",
    prepare: async () => {
      const { email, nextCode } = await userWithTwoFactor();
      return timedRequest("app code", "POST", "/api/auth/two-factor/verify", { challenge: await challengeFor(email), code: nextCode }, [200]);
    },
  },
  {
    label: "two-factor: second step, recovery code",
    prepare: async () => {
      const { email, recoveryCodes } = await userWithTwoFactor();
      return timedRequest("recovery code", "POST", "/api/auth/two-factor/verify", { challenge: await challengeFor(email), code: recoveryCodes[0] }, [200]);
    },
  },
  {
    label: "password sign-in, paid profile (story 6.10 scrypt)",
    prepare: async () => {
      const email = freshEmail();
      const password = "correct-horse-battery-staple";
      expectStatus("password sign-up (setup)", await send("POST", "/api/auth/sign-up/email", { email, password, name: "Bench" }), 200);
      return timedRequest("password sign-in", "POST", "/api/auth/sign-in/email", { email, password }, [200]);
    },
  },
];

const medianOf = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
/** Median wall time of `RUNS` requests to `path` (after one warm-up). */
async function medianWall(path: string): Promise<number> {
  expectStatus(path, await send("GET", path), 200);
  const walls: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const start = performance.now();
    expectStatus(path, await send("GET", path), 200);
    walls.push(performance.now() - start);
  }
  return medianOf(walls);
}

try {
  expectStatus("setup", await send("POST", "/__setup"), 200);
  // Calibration: the floor (a request that does nothing) and the local cost of one D1 call and one mocked fetch.
  const floor = await medianWall("/__noop");
  const perD1 = Math.max(0, ((await medianWall("/__d1?n=20")) - floor) / 20);
  const perFetch = Math.max(0, ((await medianWall("/__fetch?n=20")) - floor) / 20);
  console.log(`one request per run, ${RUNS} runs after one warm-up; ms of wall time in workerd (Miniflare)`);
  console.log(`calibration: no-op floor ${floor.toFixed(1)} ms, one local D1 call ${perD1.toFixed(2)} ms, one mocked outbound fetch ${perFetch.toFixed(2)} ms`);
  const head = ["median", "min", "max", "D1", "fetch", "est. CPU"].map((h) => h.padStart(8)).join(" ");
  console.log(`${"path".padEnd(56)} ${head}`);
  for (const candidate of CANDIDATES) {
    await (
      await candidate.prepare()
    )();
    const walls: number[] = [];
    let io = { d1: 0, fetches: 0 };
    for (let i = 0; i < RUNS; i++) {
      const timed = await candidate.prepare();
      const start = performance.now();
      await timed();
      walls.push(performance.now() - start);
      io = lastIo;
    }
    const median = medianOf(walls);
    const estimate = Math.max(0, median - floor - io.d1 * perD1 - io.fetches * perFetch);
    const cells = [median, Math.min(...walls), Math.max(...walls)].map((v) => v.toFixed(1).padStart(8));
    cells.push(String(io.d1).padStart(8), String(io.fetches).padStart(8), estimate.toFixed(1).padStart(8));
    console.log(`${candidate.label.padEnd(56)} ${cells.join(" ")}`);
  }
  console.log("");
  console.log("median/min/max: the whole request as Miniflare dispatches it. D1 / fetch: the D1 calls and (mocked) outbound fetches the");
  console.log("request made. est. CPU = median - no-op floor - D1 calls x one D1 call - fetches x one fetch: the I/O waits and the");
  console.log("dispatch are not CPU on the platform. A real query that writes costs more locally than the calibration's SELECT 1, so");
  console.log("the estimate leans high. The no-op row's estimate is 0 by construction. Numbers depend on the machine.");
  console.log("The passkey rows (story 6.18) run @better-auth/passkey with a software authenticator (an ES256 key in this process);");
  console.log("the signature-only row is the ECDSA check alone, for comparison.");
} finally {
  await mf.dispose();
}
