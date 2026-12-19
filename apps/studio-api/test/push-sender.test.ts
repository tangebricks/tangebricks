// Story 12.7: the push sender. A stub push service stands in for FCM: it records each request and decrypts the body with
// the test device's own keys (an independent RFC 8291 decoder below), so the tests read exactly what a browser would.
//
//   encryption         -> RFC 8291's worked example, byte for byte
//   payload            -> the closed { title, url }: project and agent names (owner decision, option B), " (risky)",
//                         the fixed sentences when a name is missing, plain one-line names, caps, nothing else
//   recipients         -> owner, admin and builder devices get one push; a viewer, a removed member and another org's
//                         member get nothing; a row made with an old VAPID key is skipped
//   limits             -> a second event within the minute is coalesced, the next minute sends again; the hourly cap
//   cleanup            -> 410 and 404 delete the row; 5 failures in a row delete it; a success resets the count;
//                         expired and stale rows are deleted
//   VAPID              -> the JWT verifies against the public key, with the push service's origin and the subject
//   secrets            -> no request header or body and no log line holds the private key (or its prefix) or an endpoint
//   the DO             -> a real agent proposal pushes through the Blueprint DO; a decided event doesn't; a push service
//                         that fails or throws leaves the write's response unchanged
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import approvalsSql from "../migrations/0006_approval_requests.sql?raw";
import type { BlueprintDO } from "../src/blueprint-do.ts";
import type { InboxFrame } from "../src/inbox-events.ts";
import { app as studioApp } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { encryptPushMessage } from "../src/push/encrypt.ts";
import { buildPushPayload, PUSH_TITLE_MAX } from "../src/push/payload.ts";
import { PUSH_MAX_FAILURES, sendInboxPush } from "../src/push/send.ts";
import type { InboxPushDeps, PushFetch } from "../src/push/send.ts";
import { generateVapidPair } from "../../../scripts/lib/vapid-pair.ts";
import { joinOrgDirectly } from "./org-member.ts";

type Key = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

const rawEnv = env as unknown as StudioApiEnv;
const db = rawEnv.STUDIO_DB as D1Like;
const BASE_ENV: StudioApiEnv = { ...rawEnv, BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef" };
let TEST_ENV: StudioApiEnv = BASE_ENV;
let VAPID: { publicKey: string; privateKey: string };
const SUBJECT = "mailto:push-sender-test@example.com";

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const fromB64url = (value: string) =>
  Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4)), (c) => c.charCodeAt(0));
const standardB64 = (value: string) => btoa(String.fromCharCode(...fromB64url(value))).replace(/=+$/, "");

beforeAll(async () => {
  VAPID = await generateVapidPair();
  TEST_ENV = { ...BASE_ENV, VAPID_PUBLIC_KEY: VAPID.publicKey, VAPID_PRIVATE_KEY: VAPID.privateKey, VAPID_SUBJECT: SUBJECT };
  await applyMigration(db, approvalsSql);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------------------------------------------------
// The stub push service and its decoder

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, bytes: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bytes * 8));
}

/** RFC 8291 decryption, as a browser does it, with the device's private key and auth secret. */
async function decryptPush(body: Uint8Array, device: Device): Promise<string> {
  const salt = body.slice(0, 16);
  const recordSize = new DataView(body.buffer, body.byteOffset).getUint32(16);
  const idLength = body[20]!;
  const serverPublic = body.slice(21, 21 + idLength);
  const sealed = body.slice(21 + idLength);
  expect(recordSize).toBe(4096);
  expect(idLength).toBe(65);
  const serverKey = await crypto.subtle.importKey("raw", serverPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: serverKey }, device.privateKey, 256));
  const enc = new TextEncoder();
  const keyInfo = new Uint8Array([...enc.encode("WebPush: info\0"), ...fromB64url(device.p256dh), ...serverPublic]);
  const ikm = await hkdf(fromB64url(device.auth), secret, keyInfo, 32);
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  const padded = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, aes, sealed));
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end -= 1;
  expect(padded[end]).toBe(2);
  return new TextDecoder().decode(padded.slice(0, end));
}

interface Received {
  endpoint: string;
  headers: Record<string, string>;
  body: Uint8Array;
}

/** A push service: records each request; answers `status(endpoint)` (201 by default) or throws when it says "throw". */
function pushService(status: (endpoint: string) => number | "throw" = () => 201) {
  const received: Received[] = [];
  const fetch: PushFetch = async (url, init) => {
    received.push({ endpoint: url, headers: init.headers, body: init.body });
    const answer = status(url);
    if (answer === "throw") throw new Error(`connect failed to ${url}`);
    return new Response(null, { status: answer });
  };
  return { received, fetch, to: (d: Device) => received.filter((r) => r.endpoint === d.endpoint) };
}

// ---------------------------------------------------------------------------------------------------------------------
// The world: an org with an owner, an admin, a builder, a viewer and a member who leaves, plus another org

async function call(path: string, options: { method?: string; token?: string; body?: unknown } = {}) {
  const headers = new Headers();
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  let rawBody: string | undefined;
  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
    rawBody = JSON.stringify(options.body);
  }
  const res = await studioApp.fetch(
    new Request(`https://example.test${path}`, { method: options.method ?? (rawBody !== undefined ? "POST" : "GET"), headers, body: rawBody }),
    TEST_ENV,
  );
  const text = await res.text();
  return { status: res.status, text, body: text ? (JSON.parse(text) as Record<string, any>) : {} };
}

let counter = 0;
async function signUp(label: string): Promise<{ token: string; userId: string }> {
  counter += 1;
  const email = `push-sender-${label}-${counter}-${crypto.randomUUID().slice(0, 6)}@example.com`;
  const res = await call("/api/auth/signup", { body: { email, password: "PushSenderPassword123!", displayName: label } });
  expect(res.status, res.text).toBe(201);
  return { token: res.body.token as string, userId: (res.body.user as { id: string }).id };
}

interface Device {
  endpoint: string;
  p256dh: string;
  auth: string;
  privateKey: Key;
}

async function newDevice(base = "https://fcm.googleapis.com/fcm/send/"): Promise<Device> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as { privateKey: Key; publicKey: Key };
  return {
    endpoint: `${base}${crypto.randomUUID()}`,
    p256dh: b64url(new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer)),
    auth: b64url(crypto.getRandomValues(new Uint8Array(16))),
    privateKey: pair.privateKey,
  };
}

/** Turns push on for a new device of `person` in `orgId`, through the real subscribe route. */
async function subscribe(person: { token: string }, orgId: string, base?: string): Promise<Device> {
  const device = await newDevice(base);
  const res = await call(`/api/orgs/${orgId}/push/subscriptions`, {
    token: person.token,
    body: { endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth }, expirationTime: null, deviceLabel: "Phone" },
  });
  expect(res.status, res.text).toBe(201);
  return device;
}

async function world() {
  const owner = await signUp("owner");
  const admin = await signUp("admin");
  const builder = await signUp("builder");
  const viewer = await signUp("viewer");
  const leaver = await signUp("leaver");
  const outsider = await signUp("outsider");
  const suffix = `${counter}-${crypto.randomUUID().slice(0, 6)}`;
  const org = await call("/api/orgs", { token: owner.token, body: { name: "Push Sender Org", slug: `push-send-${suffix}` } });
  expect(org.status, org.text).toBe(201);
  const orgId = org.body.id as string;
  const project = `pushsend-${suffix}`;
  expect((await call(`/api/orgs/${orgId}/projects`, { token: owner.token, body: { project } })).status).toBe(201);
  await joinOrgDirectly(db, orgId, admin.userId, "admin");
  await joinOrgDirectly(db, orgId, builder.userId, "builder");
  await joinOrgDirectly(db, orgId, viewer.userId, "viewer");
  await joinOrgDirectly(db, orgId, leaver.userId, "builder");
  const otherOrg = await call("/api/orgs", { token: outsider.token, body: { name: "Other Org", slug: `push-other-${suffix}` } });
  expect(otherOrg.status, otherOrg.text).toBe(201);
  const issued = await call(`/api/orgs/${orgId}/mcp-tokens`, {
    token: owner.token,
    body: { projectId: project, scopes: ["read", "edit"], clientName: "Claude Desktop" },
  });
  expect(issued.status, issued.text).toBe(201);
  const devices = {
    owner: await subscribe(owner, orgId),
    admin: await subscribe(admin, orgId),
    builder: await subscribe(builder, orgId),
    viewer: await subscribe(viewer, orgId),
    leaver: await subscribe(leaver, orgId),
    outsider: await subscribe(outsider, otherOrg.body.id as string),
  };
  // The leaver is removed from the org directly (as a removal racing the send would leave it): their row is still there.
  await db.prepare("DELETE FROM studio_org_members WHERE org_id = ? AND user_id = ?").bind(orgId, leaver.userId).run();
  const tokenRow = await db.prepare("SELECT id FROM studio_mcp_tokens WHERE project_id = ? LIMIT 1").bind(project).first<{ id: string }>();
  return { orgId, project, owner, ownerId: owner.userId, builderId: builder.userId, devices, agent: issued.body.token as string, tokenId: tokenRow!.id };
}

function vapidEnv(extra: Record<string, unknown> = {}) {
  return { VAPID_PUBLIC_KEY: VAPID.publicKey, VAPID_PRIVATE_KEY: VAPID.privateKey, VAPID_SUBJECT: SUBJECT, ...extra };
}

function frameFor(project: string, input: Partial<InboxFrame> = {}): InboxFrame {
  return {
    type: "inbox",
    project,
    kind: "proposal",
    id: `prop_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
    event: "created",
    title: "Adds the table invoices with secret_column",
    risk: "normal",
    at: new Date().toISOString(),
    ...input,
  };
}

function depsFor(fetch: PushFetch, options: { now?: number; env?: Record<string, unknown>; agent?: string | null } = {}): InboxPushDeps {
  return {
    db,
    env: vapidEnv(options.env),
    fetch,
    proposalAgent: () => (options.agent === undefined ? "Claude Desktop" : options.agent),
    ...(options.now !== undefined ? { now: () => options.now! } : {}),
  };
}

async function subscriptionRow(endpoint: string) {
  return db
    .prepare("SELECT id, failure_count, last_success_at, vapid_key_id FROM studio_push_subscriptions WHERE endpoint = ?")
    .bind(endpoint)
    .first<{ id: string; failure_count: number; last_success_at: string | null; vapid_key_id: string }>();
}

// ---------------------------------------------------------------------------------------------------------------------

describe("Story 12.7: RFC 8291 encryption", () => {
  it("gives RFC 8291's worked example byte for byte (Section 5, Appendix A)", async () => {
    const serverPublic = fromB64url("BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8");
    const serverPrivate = await crypto.subtle.importKey(
      "jwk",
      {
        kty: "EC",
        crv: "P-256",
        d: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
        x: b64url(serverPublic.slice(1, 33)),
        y: b64url(serverPublic.slice(33, 65)),
      },
      { name: "ECDH", namedCurve: "P-256" },
      false,
      ["deriveBits"],
    );
    const body = await encryptPushMessage(
      { p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg" },
      new TextEncoder().encode("When I grow up, I want to be a watermelon"),
      { server: { privateKey: serverPrivate, publicKey: serverPublic }, salt: fromB64url("DGv6ra1nlYgDCS1FRnbzlw") },
    );
    expect(b64url(body)).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    );
  });

  it("refuses malformed keys and a message too long for one record", async () => {
    const device = await newDevice();
    await expect(encryptPushMessage({ p256dh: "AAAA", auth: device.auth }, new Uint8Array(1))).rejects.toThrow(/p256dh/);
    await expect(encryptPushMessage({ p256dh: device.p256dh, auth: "AAAA" }, new Uint8Array(1))).rejects.toThrow(/auth/);
    await expect(encryptPushMessage(device, new Uint8Array(5000))).rejects.toThrow(/too long/);
  });
});

describe("Story 12.7: the payload builder (owner decision, option B)", () => {
  const base = { project: "acme-shop", itemId: "prop_0123456789abcdef", kind: "proposal" as const, risky: false };

  it("names the project and the agent, says (risky) for a risky item, and links to the item", () => {
    expect(buildPushPayload({ ...base, projectName: "Acme shop", agentName: "Claude Desktop" })).toEqual({
      title: 'Acme shop: agent "Claude Desktop" suggests a change',
      url: "/p/acme-shop/inbox/prop_0123456789abcdef",
    });
    expect(buildPushPayload({ ...base, kind: "approval", itemId: "apr_1", risky: true, projectName: "Acme shop", agentName: "Claude Desktop" })).toEqual({
      title: 'Acme shop: agent "Claude Desktop" needs your approval (risky)',
      url: "/p/acme-shop/inbox/apr_1",
    });
  });

  it("falls back to the fixed sentences, and to the slug for the project", () => {
    expect(buildPushPayload({ ...base })?.title).toBe("acme-shop: An agent suggested a change");
    expect(buildPushPayload({ ...base, kind: "approval", action: "deploy", agentName: " \n\t " })?.title).toBe("acme-shop: An agent asks to deploy");
    expect(buildPushPayload({ ...base, kind: "approval", action: "mystery" })?.title).toBe("acme-shop: An agent asks for your approval");
  });

  it("makes names one plain line and caps them and the title", () => {
    const title = buildPushPayload({ ...base, projectName: "Acme\nshop\u202e\u0000", agentName: "Bad\r\nAgent\u2028Name" })!.title;
    expect(title).toBe('Acme shop: agent "Bad Agent Name" suggests a change');
    const long = buildPushPayload({ ...base, risky: true, projectName: "P".repeat(500), agentName: "A".repeat(500) })!.title;
    expect([...long].length).toBeLessThanOrEqual(PUSH_TITLE_MAX);
    expect(long.endsWith(" (risky)")).toBe(true);
    expect(long).not.toMatch(/P{41}|A{41}/);
  });

  it("has a closed shape: only title and url, whatever else the caller holds", () => {
    const sneaky = {
      ...base,
      projectName: "Acme",
      agentName: "Bot",
      summary: "DROP TABLE invoices",
      diff: { ops: ["secret"] },
      reasons: ["touches secrets"],
      title: "plain summary",
    } as unknown as Parameters<typeof buildPushPayload>[0];
    const payload = buildPushPayload(sneaky)!;
    expect(Object.keys(payload)).toEqual(["title", "url"]);
    expect(JSON.stringify(payload)).not.toMatch(/DROP|invoices|secret|plain summary/);
  });

  it("gives no payload when the deep link can't be made", () => {
    expect(buildPushPayload({ ...base, project: "../evil" })).toBeNull();
    expect(buildPushPayload({ ...base, itemId: "a/b" })).toBeNull();
    expect(buildPushPayload({ ...base, itemId: "" })).toBeNull();
  });
});

describe("Story 12.7: sending", () => {
  it("a new suggestion: one push per owner, admin and builder device, decrypting to exactly { title, url }; none for a viewer, a removed member or another org", async () => {
    const w = await world();
    const service = pushService();
    const frame = frameFor(w.project, { risk: "risky" });
    const report = await sendInboxPush(depsFor(service.fetch), frame);
    expect(report).toMatchObject({ sent: 3, coalesced: 0, failed: 0, removed: 0, capped: false });
    for (const who of ["owner", "admin", "builder"] as const) {
      const got = service.to(w.devices[who]);
      expect(got, who).toHaveLength(1);
      const payload = JSON.parse(await decryptPush(got[0]!.body, w.devices[who])) as Record<string, unknown>;
      expect(Object.keys(payload)).toEqual(["title", "url"]);
      expect(payload).toEqual({ title: `${w.project}: agent "Claude Desktop" suggests a change (risky)`, url: `/p/${w.project}/inbox/${frame.id}` });
      expect(got[0]!.headers).toMatchObject({ "content-encoding": "aes128gcm", ttl: "86400", urgency: "normal" });
      expect(got[0]!.headers.topic).toMatch(/^[A-Za-z0-9_-]{32}$/);
    }
    for (const who of ["viewer", "leaver", "outsider"] as const) expect(service.to(w.devices[who]), who).toEqual([]);
    expect(service.received).toHaveLength(3);
    // The removed member's row is gone (12.2's rule, run on each send).
    expect(await subscriptionRow(w.devices.leaver.endpoint)).toBeNull();
    expect((await subscriptionRow(w.devices.owner.endpoint))?.last_success_at).toEqual(expect.any(String));
  });

  it("uses the project's display name, and an approval's agent and action", async () => {
    const w = await world();
    await db.prepare("UPDATE projects SET display_name = ? WHERE project_id = ?").bind("Acme shop", w.project).run();
    const approvalId = `apr_${crypto.randomUUID().replace(/-/g, "")}`;
    const now = new Date().toISOString();
    await db
      .prepare(
        `INSERT INTO studio_approval_requests (id, org_id, project_id, action, env, blueprint_rev, requested_by_token, created_at, expires_at)
         VALUES (?, ?, ?, 'deploy', 'production', 1, ?, ?, ?)`,
      )
      .bind(approvalId, w.orgId, w.project, w.tokenId, now, new Date(Date.now() + 3_600_000).toISOString())
      .run();
    const service = pushService();
    await sendInboxPush(depsFor(service.fetch), frameFor(w.project, { kind: "approval", id: approvalId, risk: "risky" }));
    const got = service.to(w.devices.owner);
    expect(got).toHaveLength(1);
    expect(JSON.parse(await decryptPush(got[0]!.body, w.devices.owner))).toEqual({
      title: 'Acme shop: agent "Claude Desktop" needs your approval (risky)',
      url: `/p/${w.project}/inbox/${approvalId}`,
    });
    expect(got[0]!.headers.urgency).toBe("high");
  });

  it("only created events push", async () => {
    const w = await world();
    const service = pushService();
    for (const event of ["updated", "decided", "expired"] as const) {
      expect(await sendInboxPush(depsFor(service.fetch), frameFor(w.project, { event }))).toBeNull();
    }
    expect(service.received).toEqual([]);
  });

  it("the VAPID JWT verifies against the public key, for the push service's origin and Studio's subject", async () => {
    const w = await world();
    const service = pushService();
    const nowMs = Date.now();
    await sendInboxPush(depsFor(service.fetch, { now: nowMs }), frameFor(w.project));
    const auth = service.to(w.devices.owner)[0]!.headers.authorization!;
    const match = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(auth);
    expect(match).not.toBeNull();
    const [, header, claims, signature, k] = match!;
    expect(k).toBe(VAPID.publicKey);
    expect(JSON.parse(new TextDecoder().decode(fromB64url(header!)))).toEqual({ typ: "JWT", alg: "ES256" });
    const body = JSON.parse(new TextDecoder().decode(fromB64url(claims!))) as { aud: string; exp: number; sub: string };
    expect(body.aud).toBe("https://fcm.googleapis.com");
    expect(body.sub).toBe(SUBJECT);
    expect(body.exp).toBeGreaterThan(nowMs / 1000);
    expect(body.exp).toBeLessThanOrEqual(nowMs / 1000 + 24 * 3600);
    const publicKey = await crypto.subtle.importKey("raw", fromB64url(VAPID.publicKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      publicKey,
      fromB64url(signature!),
      new TextEncoder().encode(`${header}.${claims}`),
    );
    expect(ok).toBe(true);
  });

  it("coalesces: a second event within the minute sends nothing to the same devices; the next minute sends again", async () => {
    const w = await world();
    const service = pushService();
    const t0 = Date.now();
    expect((await sendInboxPush(depsFor(service.fetch, { now: t0 }), frameFor(w.project)))?.sent).toBe(3);
    const second = await sendInboxPush(depsFor(service.fetch, { now: t0 + 30_000 }), frameFor(w.project));
    expect(second).toMatchObject({ sent: 0, coalesced: 3 });
    expect(service.received).toHaveLength(3);
    expect((await sendInboxPush(depsFor(service.fetch, { now: t0 + 61_000 }), frameFor(w.project)))?.sent).toBe(3);
    expect(service.to(w.devices.owner)).toHaveLength(2);
  });

  it("stops at the hourly cap, counted apart for suggestions and approval requests", async () => {
    const w = await world();
    const service = pushService();
    const limits = { PX_RATE_LIMITS: JSON.stringify({ "push-project-suggestions": { limit: 1, windowSeconds: 3600 } }) };
    // Inside one clock hour, so the fixed cap window is the same for all three events.
    const t0 = Math.floor(Date.now() / 3_600_000) * 3_600_000 + 60_000;
    expect((await sendInboxPush(depsFor(service.fetch, { now: t0, env: limits }), frameFor(w.project)))?.sent).toBe(3);
    const capped = await sendInboxPush(depsFor(service.fetch, { now: t0 + 120_000, env: limits }), frameFor(w.project));
    expect(capped).toMatchObject({ capped: true, sent: 0 });
    expect(service.received).toHaveLength(3);
    // A flood of suggestions doesn't silence an approval request.
    const approval = await sendInboxPush(depsFor(service.fetch, { now: t0 + 240_000, env: limits }), frameFor(w.project, { kind: "approval", id: "apr_0123" }));
    expect(approval).toMatchObject({ capped: false, sent: 3 });
  });

  it("coalesced events don't use up the hourly cap", async () => {
    const w = await world();
    const service = pushService();
    const limits = { PX_RATE_LIMITS: JSON.stringify({ "push-project-suggestions": { limit: 2, windowSeconds: 3600 } }) };
    // Inside one clock hour, so the fixed cap window is the same for all three events.
    const t0 = Math.floor(Date.now() / 3_600_000) * 3_600_000 + 60_000;
    expect((await sendInboxPush(depsFor(service.fetch, { now: t0, env: limits }), frameFor(w.project)))?.sent).toBe(3);
    for (let i = 1; i <= 5; i += 1) {
      expect(await sendInboxPush(depsFor(service.fetch, { now: t0 + i * 5_000, env: limits }), frameFor(w.project))).toMatchObject({
        coalesced: 3,
        capped: false,
      });
    }
    // Had the coalesced events counted, this one would be capped.
    expect(await sendInboxPush(depsFor(service.fetch, { now: t0 + 61_000, env: limits }), frameFor(w.project))).toMatchObject({ sent: 3, capped: false });
    // And a capped event gives its slots back: once the cap is over, the next event in the same minute still pushes.
    expect(await sendInboxPush(depsFor(service.fetch, { now: t0 + 122_000, env: limits }), frameFor(w.project))).toMatchObject({ capped: true });
    const later = { PX_RATE_LIMITS: JSON.stringify({ "push-project-suggestions": { limit: 100, windowSeconds: 3600 } }) };
    expect(await sendInboxPush(depsFor(service.fetch, { now: t0 + 125_000, env: later }), frameFor(w.project))).toMatchObject({ sent: 3 });
  });

  it("410 and 404 delete the device at once; a success resets the failure count", async () => {
    const w = await world();
    const { owner, admin, builder } = w.devices;
    const answers = new Map<string, number | "throw">([
      [owner.endpoint, 410],
      [admin.endpoint, 404],
      [builder.endpoint, 503],
    ]);
    const service = pushService((endpoint) => answers.get(endpoint) ?? 201);
    const t = Date.now();
    const first = await sendInboxPush(depsFor(service.fetch, { now: t }), frameFor(w.project));
    expect(first).toMatchObject({ removed: 2, failed: 1 });
    expect(await subscriptionRow(owner.endpoint)).toBeNull();
    expect(await subscriptionRow(admin.endpoint)).toBeNull();
    expect((await subscriptionRow(builder.endpoint))?.failure_count).toBe(1);
    answers.set(builder.endpoint, 201);
    await sendInboxPush(depsFor(service.fetch, { now: t + 61_000 }), frameFor(w.project));
    expect((await subscriptionRow(builder.endpoint))?.failure_count).toBe(0);
  });

  it("5xx, 429 and network errors delete a device only after 5 in a row with no success for a day; other 4xx count nothing", async () => {
    const w = await world();
    const { owner, builder } = w.devices;
    const answers = new Map<string, number | "throw">([[owner.endpoint, 400]]);
    const service = pushService((endpoint) => answers.get(endpoint) ?? 201);
    let t = Date.now();
    // A success now: the device worked within the span.
    await sendInboxPush(depsFor(service.fetch, { now: t }), frameFor(w.project));
    // An outage and a rate limit: more than 5 failures in a row within the day delete nothing.
    const failures: Array<number | "throw"> = [503, 429, "throw", 500, 429, 503, "throw"];
    expect(failures.length).toBeGreaterThan(PUSH_MAX_FAILURES);
    for (const answer of failures) {
      answers.set(builder.endpoint, answer);
      t += 61_000;
      await sendInboxPush(depsFor(service.fetch, { now: t }), frameFor(w.project));
    }
    expect((await subscriptionRow(builder.endpoint))?.failure_count).toBe(failures.length);
    // A 400 is counted nowhere.
    expect((await subscriptionRow(owner.endpoint))?.failure_count).toBe(0);
    // With no success for a day (its last success and its subscribe both older), the next failure deletes it.
    const old = new Date(t - 25 * 3600 * 1000).toISOString();
    await db.prepare("UPDATE studio_push_subscriptions SET last_success_at = ?, created_at = ? WHERE endpoint = ?").bind(old, old, builder.endpoint).run();
    t += 61_000;
    const last = await sendInboxPush(depsFor(service.fetch, { now: t }), frameFor(w.project));
    expect(last?.removed).toBe(1);
    expect(await subscriptionRow(builder.endpoint)).toBeNull();
    expect(await subscriptionRow(owner.endpoint)).not.toBeNull();
  });

  it("a 401 or 403 stops the send to that push host, deletes and counts nothing, and warns once without an endpoint", async () => {
    const w = await world();
    const mozilla = await subscribe(w.owner, w.orgId, "https://updates.push.services.mozilla.com/wpush/v2/");
    const warnings: string[] = [];
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warnings.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    });
    for (const [index, refusal] of [403, 401].entries()) {
      const service = pushService((endpoint) => (endpoint.startsWith("https://fcm.googleapis.com/") ? refusal : 201));
      warnings.length = 0;
      const report = await sendInboxPush(depsFor(service.fetch, { now: Date.now() + (index + 1) * 120_000 }), frameFor(w.project));
      // One FCM device was tried; the other two weren't; Mozilla still got its push.
      expect(service.received.filter((r) => r.endpoint.startsWith("https://fcm.googleapis.com/"))).toHaveLength(1);
      expect(service.to(mozilla)).toHaveLength(1);
      expect(report).toMatchObject({ sent: 1, blocked: 3, removed: 0, failed: 0 });
      for (const who of ["owner", "admin", "builder"] as const) expect((await subscriptionRow(w.devices[who].endpoint))?.failure_count, who).toBe(0);
      expect(warnings.filter((line) => line.includes("refused Studio's VAPID header"))).toHaveLength(1);
      expect(warnings.join("\n")).toContain("fcm.googleapis.com");
      for (const device of [...Object.values(w.devices), mozilla]) expect(warnings.join("\n")).not.toContain(device.endpoint);
    }
  });

  it("a hanging push service times out and counts a failure", async () => {
    const w = await world();
    const hanging: PushFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("timed out")));
      });
    const started = Date.now();
    const report = await sendInboxPush({ ...depsFor(hanging), timeoutMs: 50 }, frameFor(w.project));
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(report).toMatchObject({ sent: 0, failed: 3 });
    expect((await subscriptionRow(w.devices.owner.endpoint))?.failure_count).toBe(1);
  });

  it("nobody gets a push after a downgrade to viewer, and nothing is sent for a deleted project", async () => {
    const w = await world();
    await joinOrgDirectly(db, w.orgId, w.builderId, "viewer");
    const service = pushService();
    expect(await sendInboxPush(depsFor(service.fetch), frameFor(w.project))).toMatchObject({ sent: 2 });
    expect(service.to(w.devices.builder)).toEqual([]);
    await db.prepare("DELETE FROM projects WHERE project_id = ?").bind(w.project).run();
    expect(await sendInboxPush(depsFor(service.fetch, { now: Date.now() + 120_000 }), frameFor(w.project))).toBeNull();
    expect(service.received).toHaveLength(2);
  });

  it("skips a device made with another VAPID key, and deletes expired and stale ones", async () => {
    const w = await world();
    await db.prepare("UPDATE studio_push_subscriptions SET vapid_key_id = 'ffffffffffffffff' WHERE endpoint = ?").bind(w.devices.owner.endpoint).run();
    await db
      .prepare("UPDATE studio_push_subscriptions SET expires_at = ? WHERE endpoint = ?")
      .bind(new Date(Date.now() - 1000).toISOString(), w.devices.admin.endpoint)
      .run();
    await db
      .prepare("UPDATE studio_push_subscriptions SET last_seen_at = ? WHERE endpoint = ?")
      .bind(new Date(Date.now() - 61 * 24 * 3600 * 1000).toISOString(), w.devices.builder.endpoint)
      .run();
    const service = pushService();
    const report = await sendInboxPush(depsFor(service.fetch), frameFor(w.project));
    expect(report).toMatchObject({ sent: 0 });
    expect(service.received).toEqual([]);
    expect(await subscriptionRow(w.devices.owner.endpoint)).not.toBeNull();
    expect(await subscriptionRow(w.devices.admin.endpoint)).toBeNull();
    expect(await subscriptionRow(w.devices.builder.endpoint)).toBeNull();
  });

  it("old-key rows don't crowd valid devices out of the per-event limit", async () => {
    const w = await world();
    // 60 rows made with an old key, all seen more recently than the valid devices.
    const recent = new Date(Date.now() + 60_000).toISOString();
    const inserts = Array.from({ length: 60 }, (_, i) =>
      db
        .prepare(
          `INSERT INTO studio_push_subscriptions (id, user_id, org_id, endpoint, endpoint_hash, p256dh, auth, vapid_key_id, created_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, 'x', 'x', 'ffffffffffffffff', ?, ?)`,
        )
        .bind(
          `psub_old_${w.project}_${i}`,
          w.ownerId,
          w.orgId,
          `https://fcm.googleapis.com/fcm/send/old-${w.project}-${i}`,
          `old-${w.project}-${i}`,
          recent,
          recent,
        ),
    );
    await db.batch(inserts);
    const service = pushService();
    expect(await sendInboxPush(depsFor(service.fetch), frameFor(w.project))).toMatchObject({ sent: 3 });
    expect(service.received.every((r) => !r.endpoint.includes("/old-"))).toBe(true);
  });

  it("no request header or body, and no log line, holds the private key or an endpoint", async () => {
    const w = await world();
    const lines: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
      });
    }
    const answers = new Map<string, number | "throw">([
      [w.devices.owner.endpoint, 500],
      [w.devices.admin.endpoint, "throw"],
    ]);
    const service = pushService((endpoint) => answers.get(endpoint) ?? 201);
    await sendInboxPush(depsFor(service.fetch), frameFor(w.project));
    expect(service.received).toHaveLength(3);
    expect(lines.length).toBeGreaterThan(0);
    const secrets = [VAPID.privateKey, standardB64(VAPID.privateKey), VAPID.privateKey.slice(0, 16), standardB64(VAPID.privateKey).slice(0, 16)];
    for (const request of service.received) {
      const texts = [JSON.stringify(request.headers), b64url(request.body), btoa(String.fromCharCode(...request.body)), new TextDecoder().decode(request.body)];
      for (const text of texts) for (const secret of secrets) expect(text).not.toContain(secret);
    }
    const logged = lines.join("\n");
    for (const secret of secrets) expect(logged).not.toContain(secret);
    for (const device of Object.values(w.devices)) expect(logged).not.toContain(device.endpoint);
    expect(logged).toContain("fcm.googleapis.com");
  });
});

describe("Story 12.7: through the Blueprint DO", () => {
  let rpcId = 1;
  async function propose(w: { agent: string; project: string }, displayName: string) {
    const res = await call("/mcp", {
      token: w.agent,
      body: {
        jsonrpc: "2.0",
        id: rpcId++,
        method: "tools/call",
        params: { name: "apply_ops", arguments: { project: w.project, ops: [{ opId: `n-${rpcId}`, type: "set_metadata", metadata: { displayName } }] } },
      },
    });
    expect(res.status).toBe(200);
    const result = res.body.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError, result.content[0]?.text).not.toBe(true);
    return { status: res.status, json: JSON.parse(result.content[0]!.text) as Record<string, unknown> };
  }

  const stubOf = (project: string) => rawEnv.BLUEPRINT_DO.get(rawEnv.BLUEPRINT_DO.idFromName(project));

  /** Points the project's DO at a stub push service and the test's VAPID keys (the DO's own env has none). */
  async function useService(project: string, fetch: PushFetch) {
    await runInDurableObject(stubOf(project), (instance: BlueprintDO) => {
      const original = instance.inboxPusher.deps;
      instance.inboxPusher.deps = () => ({ ...original(), env: vapidEnv(), fetch });
    });
  }

  const settled = (project: string) => runInDurableObject(stubOf(project), (instance: BlueprintDO) => instance.inboxPusher.settled());

  it("an agent's suggestion pushes with the agent's name; accepting it (decided) pushes nothing", async () => {
    const w = await world();
    const service = pushService();
    await useService(w.project, service.fetch);
    const { json } = await propose(w, "First");
    await settled(w.project);
    const proposalId = json.proposalId as string;
    expect(service.received).toHaveLength(3);
    expect(JSON.parse(await decryptPush(service.to(w.devices.builder)[0]!.body, w.devices.builder))).toEqual({
      title: `${w.project}: agent "Claude Desktop" suggests a change`,
      url: `/p/${w.project}/inbox/${proposalId}`,
    });
    const accepted = await call(`/api/projects/${w.project}/proposals/${proposalId}/accept`, { token: w.owner.token, body: {} });
    expect(accepted.status, accepted.text).toBe(200);
    await settled(w.project);
    expect(service.received).toHaveLength(3);
  });

  it("a hanging push service never holds the write", async () => {
    const w = await world();
    let started = 0;
    let finished = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await useService(w.project, async () => {
      started += 1;
      await gate;
      finished += 1;
      return new Response(null, { status: 201 });
    });
    const written = await propose(w, "While the push service hangs");
    expect(written.json.proposalId).toEqual(expect.any(String));
    // The host's first device goes alone (a 401 or 403 from it would stop the rest), and it hangs.
    await expect.poll(() => started).toBe(1);
    // The write has answered while the push is still waiting on the push service.
    expect(finished).toBe(0);
    release();
    await settled(w.project);
    expect(finished).toBe(3);
  });

  it("a push service that fails or throws leaves the write's response unchanged", async () => {
    const w = await world();
    const ok = pushService();
    await useService(w.project, ok.fetch);
    const first = await propose(w, "With a working push service");
    await settled(w.project);
    expect(ok.received).toHaveLength(3);

    const shape = (json: Record<string, unknown>) => Object.keys(json).sort();
    const failingServices = [pushService(() => 500), pushService(() => "throw")];
    for (const [index, failing] of failingServices.entries()) {
      await runInDurableObject(stubOf(w.project), (instance: BlueprintDO) => {
        // A later minute for each, so the coalescing doesn't hide the failing service.
        const later = (index + 1) * 5 * 60_000;
        instance.inboxPusher.deps = () => ({ db, env: vapidEnv(), fetch: failing.fetch, now: () => Date.now() + later });
      });
      const next = await propose(w, `With a failing push service ${crypto.randomUUID().slice(0, 4)}`);
      await settled(w.project);
      expect(failing.received.length).toBeGreaterThan(0);
      expect(next.status).toBe(first.status);
      expect(shape(next.json)).toEqual(shape(first.json));
      expect(next.json.status).toBe(first.json.status);
    }
    // And a sender that throws outright (its deps can't even be made) is caught too.
    await runInDurableObject(stubOf(w.project), (instance: BlueprintDO) => {
      instance.inboxPusher.deps = () => {
        throw new Error("no deps");
      };
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const last = await propose(w, "With a broken sender");
    expect(shape(last.json)).toEqual(shape(first.json));
    expect(errors).toHaveBeenCalled();
  });
});
