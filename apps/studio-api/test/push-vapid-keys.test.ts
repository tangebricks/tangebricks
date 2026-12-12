// Story 12.3: Studio's VAPID keys are held server-side and never exposed. With the pair and a subject set, the public-key
// route answers the public key and its id, and no response (body or header) or captured log line in these push calls
// holds the private key. With the private key missing, malformed or not matching, or the subject missing or wrong, push
// reports PUSH_NOT_CONFIGURED (503) while the rest of the API serves, with one warning per bad set of values that names
// what is wrong and never a key. The private key is held as a non-extractable CryptoKey. A new pair is a new key id:
// a device subscribed with the old pair keeps the old id until it subscribes again. Pairs are made per run.
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app as studioApp } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { vapidConfig } from "../src/push/vapid-config.ts";
import { generateVapidPair } from "../../../scripts/lib/vapid-pair.ts";
import type { VapidPair } from "../../../scripts/lib/vapid-pair.ts";

const rawEnv = env as unknown as StudioApiEnv;
const BASE_ENV: StudioApiEnv = { ...rawEnv, BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef" };
const SUBJECT = "mailto:push-test@example.com";
let pair: VapidPair;
let other: VapidPair;
let ON: StudioApiEnv;

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

beforeAll(async () => {
  pair = await generateVapidPair();
  other = await generateVapidPair();
  ON = { ...BASE_ENV, VAPID_PUBLIC_KEY: pair.publicKey, VAPID_PRIVATE_KEY: pair.privateKey, VAPID_SUBJECT: SUBJECT };
});

// Every console line written during a test, to check none holds the private key.
let logged: string[] = [];
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  logged = [];
  for (const level of ["log", "info", "debug", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(" ")));
  }
  warn = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(" ")));
});
afterEach(() => vi.restoreAllMocks());

async function call(path: string, envFor: StudioApiEnv, options: { token?: string; body?: unknown; method?: string } = {}) {
  const headers = new Headers();
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  let body: string | undefined;
  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(options.body);
  }
  const res = await studioApp.fetch(new Request(`https://example.test${path}`, { method: options.method ?? (body ? "POST" : "GET"), headers, body }), envFor);
  const text = await res.text();
  return {
    status: res.status,
    text,
    headers: [...res.headers].map(([k, v]) => `${k}: ${v}`).join("\n"),
    body: text ? (JSON.parse(text) as Record<string, any>) : {},
  };
}

async function person(envFor: StudioApiEnv): Promise<{ token: string; orgId: string }> {
  const id = crypto.randomUUID().slice(0, 8);
  const signup = await call("/api/auth/signup", envFor, { body: { email: `vapid-${id}@example.com`, password: "PushVapidPassword123!", displayName: "Vee" } });
  expect(signup.status, signup.text).toBe(201);
  const token = signup.body.token as string;
  const org = await call("/api/orgs", envFor, { token, body: { name: "Vapid Org", slug: `vapid-org-${id}` } });
  expect(org.status, org.text).toBe(201);
  return { token, orgId: org.body.id as string };
}

async function device() {
  const browser = await generateVapidPair();
  return {
    endpoint: `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`,
    keys: { p256dh: browser.publicKey, auth: b64url(crypto.getRandomValues(new Uint8Array(16))) },
    expirationTime: null,
    deviceLabel: "Phone",
  };
}

/**
 * Nothing the caller or the logs got holds the private key, its standard-base64 spelling, or the first 16 characters of
 * either (a cut-off or partly redacted key is still a leak; 16 base64 characters are 96 bits, never a chance match).
 */
function holdsNoPrivateKey(seen: string[], privateKey: string) {
  const standard = privateKey.replace(/-/g, "+").replace(/_/g, "/");
  const fragments = [privateKey, standard, privateKey.slice(0, 16), standard.slice(0, 16)];
  for (const text of [...seen, ...logged]) for (const fragment of fragments) expect(text).not.toContain(fragment);
}

describe("Story 12.3: VAPID keys held server-side", () => {
  it("with the pair set, the public-key route answers the public key and its id; nothing holds the private key", async () => {
    const me = await person(ON);
    const key = await call("/api/push/public-key", ON, { token: me.token });
    expect(key.status, key.text).toBe(200);
    expect(key.body).toEqual({ publicKey: pair.publicKey, keyId: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect(Object.keys(key.body).sort()).toEqual(["keyId", "publicKey"]);
    const subscribed = await call(`/api/orgs/${me.orgId}/push/subscriptions`, ON, { token: me.token, body: await device() });
    expect(subscribed.status, subscribed.text).toBe(201);
    expect(subscribed.body.device.keyId).toBe(key.body.keyId);
    const listed = await call(`/api/orgs/${me.orgId}/push/subscriptions`, ON, { token: me.token });
    expect(listed.status).toBe(200);
    // The refusals too: no session, a malformed body.
    const anonymous = await call("/api/push/public-key", ON);
    expect(anonymous.status).toBe(401);
    const bad = await call(`/api/orgs/${me.orgId}/push/subscriptions`, ON, { token: me.token, body: { endpoint: "http://evil.test" } });
    expect(bad.status).toBe(400);
    holdsNoPrivateKey(
      [key, subscribed, listed, anonymous, bad].flatMap((r) => [r.text, r.headers]),
      pair.privateKey,
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it("holds the private key as a non-extractable signing key", async () => {
    const config = await vapidConfig(ON);
    expect(config).not.toBeNull();
    expect(config!.privateKey.extractable).toBe(false);
    expect(config!.privateKey.usages).toEqual(["sign"]);
    await expect(crypto.subtle.exportKey("jwk", config!.privateKey)).rejects.toThrow();
    expect(JSON.stringify(config)).not.toContain(pair.privateKey);
  });

  const broken: Array<[string, () => Partial<StudioApiEnv>, RegExp]> = [
    ["the private key missing", () => ({ VAPID_PRIVATE_KEY: undefined }), /VAPID_PRIVATE_KEY not set/],
    ["the private key blank", () => ({ VAPID_PRIVATE_KEY: "   " }), /VAPID_PRIVATE_KEY not set/],
    ["the private key malformed", () => ({ VAPID_PRIVATE_KEY: `${pair.privateKey.slice(0, 20)}!!` }), /private key is malformed/],
    ["the private key too short", () => ({ VAPID_PRIVATE_KEY: pair.privateKey.slice(0, 30) }), /private key is malformed/],
    ["another pair's private key", () => ({ VAPID_PRIVATE_KEY: other.privateKey }), /private key does not match the public key/],
    ["the public key malformed", () => ({ VAPID_PUBLIC_KEY: "not-a-key" }), /public key is not a P-256 point/],
    ["the subject missing", () => ({ VAPID_SUBJECT: undefined }), /VAPID_SUBJECT not set/],
    ["the subject not mailto: or https:", () => ({ VAPID_SUBJECT: "http://example.com" }), /subject is not mailto: or https:/],
  ];
  for (const [what, change, reason] of broken) {
    it(`with ${what}, push is off (503 PUSH_NOT_CONFIGURED), the API still serves, and one warning names no key`, async () => {
      // A fresh subject per case (unless the case is the subject), so each is its own set of values with its own warning.
      const off: StudioApiEnv = { ...ON, VAPID_SUBJECT: `mailto:${crypto.randomUUID().slice(0, 8)}@example.com`, ...change() };
      const me = await person(off);
      const seen: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const key = await call("/api/push/public-key", off, { token: me.token });
        expect(key.status).toBe(503);
        expect(key.body.error.code).toBe("PUSH_NOT_CONFIGURED");
        seen.push(key.text, key.headers);
      }
      const subscribed = await call(`/api/orgs/${me.orgId}/push/subscriptions`, off, { token: me.token, body: await device() });
      expect(subscribed.status).toBe(503);
      seen.push(subscribed.text);
      // The rest of the API serves.
      const orgs = await call("/api/orgs", off, { token: me.token });
      expect(orgs.status, orgs.text).toBe(200);
      const catalog = await call("/api/catalog", off);
      expect(catalog.status).toBeLessThan(500);
      // One warning for this set of values, naming the problem, never a key.
      const warnings = warn.mock.calls.map((args: unknown[]) => args.map(String).join(" ")).filter((line: string) => line.startsWith("Push is off"));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(reason);
      holdsNoPrivateKey(seen, pair.privateKey);
      holdsNoPrivateKey(seen, other.privateKey);
      for (const line of warnings) expect(line).not.toContain(pair.publicKey);
    });
  }

  it("rotation: a new pair has a new key id; a device keeps the id it subscribed with until it subscribes again", async () => {
    const me = await person(ON);
    const phone = await device();
    const first = await call(`/api/orgs/${me.orgId}/push/subscriptions`, ON, { token: me.token, body: phone });
    expect(first.status, first.text).toBe(201);
    const rotated: StudioApiEnv = { ...ON, VAPID_PUBLIC_KEY: other.publicKey, VAPID_PRIVATE_KEY: other.privateKey };
    const newKey = await call("/api/push/public-key", rotated, { token: me.token });
    expect(newKey.status).toBe(200);
    expect(newKey.body.keyId).not.toBe(first.body.device.keyId);
    const before = await call(`/api/orgs/${me.orgId}/push/subscriptions`, rotated, { token: me.token });
    expect(before.body.devices.map((d: { keyId: string }) => d.keyId)).toEqual([first.body.device.keyId]);
    const again = await call(`/api/orgs/${me.orgId}/push/subscriptions`, rotated, { token: me.token, body: phone });
    expect(again.status, again.text).toBe(201);
    const after = await call(`/api/orgs/${me.orgId}/push/subscriptions`, rotated, { token: me.token });
    expect(after.body.devices.map((d: { keyId: string }) => d.keyId)).toEqual([newKey.body.keyId]);
    holdsNoPrivateKey([newKey.text, before.text, again.text, after.text], other.privateKey);
  });
});
