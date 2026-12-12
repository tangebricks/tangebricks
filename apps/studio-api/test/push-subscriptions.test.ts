// Story 12.2: the push subscriptions API. A signed-in builder subscribes this device, lists and deletes their own
// devices (by id, or by endpoint for the device itself). No session, an agent's MCP token, another member's device and
// another org are each refused on every route and change nothing. Only https endpoints on browser push service hosts
// with well-formed keys are stored; the 11th device drops the least recently seen; subscribe and delete are rate
// limited (429); expired, stale and removed-member rows are gone after the next subscribe, and removing a member deletes
// their devices. The VAPID pair is made fresh per run (a fixture, never a committed key).
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { app as studioApp } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { generateVapidPair } from "../../../scripts/lib/vapid-pair.ts";
import { joinOrgDirectly } from "./org-member.ts";

const rawEnv = env as unknown as StudioApiEnv;
const db = rawEnv.STUDIO_DB as D1Like;
const BASE_ENV: StudioApiEnv = { ...rawEnv, BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef" };
let TEST_ENV: StudioApiEnv = BASE_ENV;

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

async function p256PublicKey(): Promise<string> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as {
    publicKey: Parameters<typeof crypto.subtle.exportKey>[1];
  };
  return b64url(new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer));
}

beforeAll(async () => {
  // Story 12.3: push is on only with the whole pair and a subject.
  const pair = await generateVapidPair();
  TEST_ENV = { ...BASE_ENV, VAPID_PUBLIC_KEY: pair.publicKey, VAPID_PRIVATE_KEY: pair.privateKey, VAPID_SUBJECT: "mailto:push-test@example.com" };
});

async function call(path: string, options: { method?: string; token?: string; body?: unknown; envOverride?: StudioApiEnv } = {}) {
  const headers = new Headers();
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  let rawBody: string | undefined;
  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
    rawBody = JSON.stringify(options.body);
  }
  const res = await studioApp.fetch(
    new Request(`https://example.test${path}`, { method: options.method ?? (rawBody !== undefined ? "POST" : "GET"), headers, body: rawBody }),
    options.envOverride ?? TEST_ENV,
  );
  const text = await res.text();
  return { status: res.status, text, headers: res.headers, body: text ? (JSON.parse(text) as Record<string, any>) : {} };
}

let counter = 0;
async function signUp(label: string): Promise<{ token: string; userId: string }> {
  counter += 1;
  const email = `${label}-${counter}-${crypto.randomUUID().slice(0, 6)}@example.com`;
  const res = await call("/api/auth/signup", { body: { email, password: "PushSubscriptionsPassword123!", displayName: label } });
  expect(res.status, res.text).toBe(201);
  return { token: res.body.token as string, userId: (res.body.user as { id: string }).id };
}

async function world() {
  const owner = await signUp("owner");
  const builder = await signUp("builder");
  const other = await signUp("other");
  const outsider = await signUp("outsider");
  const suffix = `${counter}-${crypto.randomUUID().slice(0, 6)}`;
  const org = await call("/api/orgs", { token: owner.token, body: { name: "Push Org", slug: `push-org-${suffix}` } });
  expect(org.status, org.text).toBe(201);
  const orgId = org.body.id as string;
  const project = `push-${suffix}`;
  expect((await call(`/api/orgs/${orgId}/projects`, { token: owner.token, body: { project } })).status).toBe(201);
  await joinOrgDirectly(db, orgId, builder.userId, "builder");
  await joinOrgDirectly(db, orgId, other.userId, "builder");
  const issued = await call(`/api/orgs/${orgId}/mcp-tokens`, {
    token: owner.token,
    body: { projectId: project, scopes: ["read", "edit"], clientName: "claude-code" },
  });
  expect(issued.status, issued.text).toBe(201);
  return { owner, builder, other, outsider, orgId, agentToken: issued.body.token as string };
}

async function device(label = "Laptop") {
  return {
    endpoint: `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`,
    keys: { p256dh: await p256PublicKey(), auth: b64url(crypto.getRandomValues(new Uint8Array(16))) },
    expirationTime: null,
    deviceLabel: label,
  };
}

const subs = (orgId: string) => `/api/orgs/${orgId}/push/subscriptions`;

async function rowCount(where: string, ...binds: unknown[]): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM studio_push_subscriptions WHERE ${where}`)
    .bind(...binds)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

describe("Story 12.2: push subscriptions", () => {
  it("the public key: signed-in people only, 503 PUSH_NOT_CONFIGURED when unset", async () => {
    const w = await world();
    const anonymous = await call("/api/push/public-key");
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.error.code).toBe("UNAUTHORIZED");
    const agent = await call("/api/push/public-key", { token: w.agentToken });
    expect(agent.status).toBe(403);
    expect(agent.body.error.code).toBe("FORBIDDEN_TOKEN_CALLER");
    const ok = await call("/api/push/public-key", { token: w.builder.token });
    expect(ok.status, ok.text).toBe(200);
    expect(ok.body).toEqual({ publicKey: TEST_ENV.VAPID_PUBLIC_KEY, keyId: expect.stringMatching(/^[0-9a-f]{16}$/) });
    for (const value of [undefined, "", "not-a-key"]) {
      const off = await call("/api/push/public-key", { token: w.builder.token, envOverride: { ...BASE_ENV, VAPID_PUBLIC_KEY: value } });
      expect(off.status).toBe(503);
      expect(off.body.error.code).toBe("PUSH_NOT_CONFIGURED");
    }
    const sub = await call(subs(w.orgId), { token: w.builder.token, body: await device(), envOverride: BASE_ENV });
    expect(sub.status).toBe(503);
    expect(await rowCount("org_id = ?", w.orgId)).toBe(0);
  });

  it("a builder subscribes, refreshes, lists and deletes their own devices; the list holds no endpoint or keys", async () => {
    const w = await world();
    const phone = await device("Phone");
    const laptop = await device("Laptop");
    const first = await call(subs(w.orgId), { token: w.builder.token, body: phone });
    expect(first.status, first.text).toBe(201);
    expect(first.body.device).toMatchObject({ deviceLabel: "Phone", pushService: "fcm.googleapis.com", keyId: expect.any(String) });
    expect((await call(subs(w.orgId), { token: w.builder.token, body: laptop })).status).toBe(201);
    // The same browser again refreshes its row (one row, new label).
    const again = await call(subs(w.orgId), { token: w.builder.token, body: { ...phone, deviceLabel: "Phone (renamed)" } });
    expect(again.status).toBe(201);
    expect(again.body.device.id).toBe(first.body.device.id);

    const listed = await call(subs(w.orgId), { token: w.builder.token });
    expect(listed.status).toBe(200);
    expect(listed.body.devices.map((d: { deviceLabel: string }) => d.deviceLabel).sort()).toEqual(["Laptop", "Phone (renamed)"]);
    expect(listed.text).not.toContain(phone.endpoint);
    expect(listed.text).not.toContain(phone.keys.p256dh);
    expect(listed.text).not.toContain(phone.keys.auth);

    expect((await call(`${subs(w.orgId)}/${first.body.device.id}`, { method: "DELETE", token: w.builder.token })).status).toBe(200);
    expect((await call(subs(w.orgId), { method: "DELETE", token: w.builder.token, body: { endpoint: laptop.endpoint } })).status).toBe(200);
    expect((await call(subs(w.orgId), { token: w.builder.token })).body.devices).toEqual([]);
  });

  it("refuses no session, an MCP token, another org and another member's device on every route, changing nothing", async () => {
    const w = await world();
    const mine = await device();
    const created = await call(subs(w.orgId), { token: w.builder.token, body: mine });
    expect(created.status).toBe(201);
    const id = created.body.device.id as string;
    const routes = [
      { method: "POST", path: subs(w.orgId), body: await device() },
      { method: "GET", path: subs(w.orgId) },
      { method: "DELETE", path: subs(w.orgId), body: { endpoint: mine.endpoint } },
      { method: "DELETE", path: `${subs(w.orgId)}/${id}` },
    ];
    for (const route of routes) {
      const label = `${route.method} ${route.path}`;
      const noSession = await call(route.path, { method: route.method, body: route.body });
      expect(noSession.status, label).toBe(401);
      expect(noSession.body.error.code, label).toBe("UNAUTHORIZED");
      const agent = await call(route.path, { method: route.method, body: route.body, token: w.agentToken });
      expect(agent.status, label).toBe(403);
      expect(agent.body.error.code, label).toBe("FORBIDDEN_TOKEN_CALLER");
      const outsider = await call(route.path, { method: route.method, body: route.body, token: w.outsider.token });
      expect(outsider.status, label).toBe(403);
      expect(outsider.body.error.code, label).toBe("FORBIDDEN_ORG");
    }
    // Another member: sees none of the builder's devices, can't delete one by id or by its endpoint, and can't take over
    // its endpoint.
    expect((await call(subs(w.orgId), { token: w.other.token })).body.devices).toEqual([]);
    expect((await call(`${subs(w.orgId)}/${id}`, { method: "DELETE", token: w.other.token })).status).toBe(404);
    expect((await call(subs(w.orgId), { method: "DELETE", token: w.other.token, body: { endpoint: mine.endpoint } })).status).toBe(404);
    const takeover = await call(subs(w.orgId), { token: w.other.token, body: { ...mine, keys: (await device()).keys } });
    expect(takeover.status).toBe(409);
    expect(takeover.body.error.code).toBe("PUSH_DEVICE_IN_USE");
    const row = await db.prepare("SELECT user_id, p256dh FROM studio_push_subscriptions WHERE id = ?").bind(id).first<{ user_id: string; p256dh: string }>();
    expect(row).toEqual({ user_id: w.builder.userId, p256dh: mine.keys.p256dh });
    expect(await rowCount("org_id = ?", w.orgId)).toBe(1);
  });

  it("stores only https endpoints on browser push services, with well-formed keys", async () => {
    const w = await world();
    const good = await device();
    const bad = [
      { ...good, endpoint: good.endpoint.replace("https:", "http:") },
      { ...good, endpoint: "https://evil.example.com/push/1" },
      { ...good, endpoint: "https://fcm.googleapis.com.evil.example/push/1" },
      { ...good, endpoint: "https://fcm.googleapis.com:8443/fcm/send/1" },
      { ...good, endpoint: "https://user:pw@fcm.googleapis.com/fcm/send/1" },
      { ...good, endpoint: "https://notify.windows.com/w/1" },
      { ...good, keys: { ...good.keys, p256dh: "AAAA" } },
      { ...good, keys: { ...good.keys, auth: "short" } },
      { ...good, extra: true },
    ];
    for (const body of bad) {
      const res = await call(subs(w.orgId), { token: w.builder.token, body });
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe("INVALID_PUSH_SUBSCRIPTION");
    }
    expect(await rowCount("org_id = ?", w.orgId)).toBe(0);
    for (const endpoint of [
      "https://updates.push.services.mozilla.com/wpush/v2/abc",
      "https://web.push.apple.com/QGx1",
      "https://wns2-par02p.notify.windows.com/w/?token=abc",
    ]) {
      expect((await call(subs(w.orgId), { token: w.builder.token, body: { ...(await device()), endpoint } })).status, endpoint).toBe(201);
    }
  });

  it("keeps at most 10 devices per user per org: the 11th drops the least recently seen", async () => {
    const w = await world();
    const ids: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const res = await call(subs(w.orgId), { token: w.builder.token, body: await device(`Device ${i}`) });
      expect(res.status).toBe(201);
      ids.push(res.body.device.id as string);
    }
    await db
      .prepare("UPDATE studio_push_subscriptions SET last_seen_at = ? WHERE id = ?")
      .bind(new Date(Date.now() - 86_400_000).toISOString(), ids[3])
      .run();
    expect((await call(subs(w.orgId), { token: w.builder.token, body: await device("Device 10") })).status).toBe(201);
    const devices = (await call(subs(w.orgId), { token: w.builder.token })).body.devices as Array<{ id: string }>;
    expect(devices).toHaveLength(10);
    expect(devices.map((d) => d.id)).not.toContain(ids[3]);
  });

  it("rate limits subscribe and delete per user with 429 and Retry-After", async () => {
    const w = await world();
    const limited = {
      ...TEST_ENV,
      PX_RATE_LIMITS: JSON.stringify({ "push-subscribe": { limit: 2, windowSeconds: 3600 }, "push-delete": { limit: 1, windowSeconds: 3600 } }),
    };
    for (let i = 0; i < 2; i += 1) expect((await call(subs(w.orgId), { token: w.builder.token, body: await device(), envOverride: limited })).status).toBe(201);
    const third = await call(subs(w.orgId), { token: w.builder.token, body: await device(), envOverride: limited });
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe("RATE_LIMITED");
    expect(Number(third.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await rowCount("org_id = ? AND user_id = ?", w.orgId, w.builder.userId)).toBe(2);
    // Another user has their own count.
    expect((await call(subs(w.orgId), { token: w.other.token, body: await device(), envOverride: limited })).status).toBe(201);

    const devices = (await call(subs(w.orgId), { token: w.builder.token })).body.devices as Array<{ id: string }>;
    expect((await call(`${subs(w.orgId)}/${devices[0]!.id}`, { method: "DELETE", token: w.builder.token, envOverride: limited })).status).toBe(200);
    const refused = await call(`${subs(w.orgId)}/${devices[1]!.id}`, { method: "DELETE", token: w.builder.token, envOverride: limited });
    expect(refused.status).toBe(429);
    expect(await rowCount("id = ?", devices[1]!.id)).toBe(1);
  });

  it("drops expired, stale and removed-member rows on the next subscribe; removing a member deletes their devices", async () => {
    const w = await world();
    const now = Date.now();
    const insert = async (id: string, userId: string, lastSeen: number, expiresAt: number | null) => {
      const iso = new Date(lastSeen).toISOString();
      await db
        .prepare(
          `INSERT INTO studio_push_subscriptions (id, user_id, org_id, endpoint, endpoint_hash, p256dh, auth, vapid_key_id, created_at, last_seen_at, expires_at)
           VALUES (?, ?, ?, ?, ?, 'k', 'a', 'kid', ?, ?, ?)`,
        )
        .bind(
          id,
          userId,
          w.orgId,
          `https://fcm.googleapis.com/fcm/send/${id}`,
          `hash-${id}`,
          iso,
          iso,
          expiresAt === null ? null : new Date(expiresAt).toISOString(),
        )
        .run();
    };
    const tag = crypto.randomUUID().slice(0, 8);
    await insert(`expired-${tag}`, w.other.userId, now, now - 1000);
    await insert(`stale-${tag}`, w.other.userId, now - 61 * 86_400_000, null);
    await insert(`gone-${tag}`, w.outsider.userId, now, null);
    await insert(`kept-${tag}`, w.other.userId, now - 86_400_000, now + 86_400_000);
    expect((await call(subs(w.orgId), { token: w.builder.token, body: await device() })).status).toBe(201);
    for (const gone of [`expired-${tag}`, `stale-${tag}`, `gone-${tag}`]) expect(await rowCount("id = ?", gone), gone).toBe(0);
    expect(await rowCount("id = ?", `kept-${tag}`)).toBe(1);

    // Removing the builder from the org (story 11.15) deletes their devices there.
    const removed = await call(`/api/orgs/${w.orgId}/members/${w.builder.userId}`, { method: "DELETE", token: w.owner.token });
    expect(removed.status, removed.text).toBe(200);
    expect(await rowCount("org_id = ? AND user_id = ?", w.orgId, w.builder.userId)).toBe(0);
    const after = await call(subs(w.orgId), { token: w.builder.token });
    expect(after.status).toBe(403);
    expect(after.body.error.code).toBe("FORBIDDEN_ORG");
  });

  it("other spellings of a stored endpoint are refused or land on the same row (409 for another member)", async () => {
    const w = await world();
    const token = crypto.randomUUID();
    const mine = { ...(await device()), endpoint: `https://fcm.googleapis.com/fcm/send/${token}` };
    expect((await call(subs(w.orgId), { token: w.builder.token, body: mine })).status).toBe(201);
    const refused = [
      `https:fcm.googleapis.com/fcm/send/${token}`,
      `https:/fcm.googleapis.com/fcm/send/${token}`,
      `https://%66cm.googleapis.com/fcm/send/${token}`,
      `https://ｆcm.googleapis.com/fcm/send/${token}`,
      `https://@fcm.googleapis.com/fcm/send/${token}`,
      `https://:@fcm.googleapis.com/fcm/send/${token}`,
      `https://fcm.googleapis.com:443/fcm/send/${token}`,
      `https://fcm.googleapis.com:/fcm/send/${token}`,
      `https://fcm.googleapis.com\\fcm/send/${token}`,
      `https://fcm.googleapis.com./fcm/send/${token}`,
    ];
    for (const endpoint of refused) {
      const res = await call(subs(w.orgId), { token: w.other.token, body: { ...mine, endpoint, keys: (await device()).keys } });
      expect(res.status, endpoint).toBe(400);
      expect(res.body.error.code, endpoint).toBe("INVALID_PUSH_SUBSCRIPTION");
      expect((await call(subs(w.orgId), { method: "DELETE", token: w.builder.token, body: { endpoint } })).status, endpoint).toBe(400);
    }
    const same = [
      `https://FCM.GoogleAPIs.com/fcm/send/${token}`,
      `HTTPS://fcm.googleapis.com/fcm/send/${token}`,
      `  https://fcm.googleapis.com/fcm/send/${token}\n`,
    ];
    for (const endpoint of same) {
      const res = await call(subs(w.orgId), { token: w.other.token, body: { ...mine, endpoint, keys: (await device()).keys } });
      expect(res.status, endpoint).toBe(409);
      expect(res.body.error.code, endpoint).toBe("PUSH_DEVICE_IN_USE");
    }
    expect(await rowCount("org_id = ?", w.orgId)).toBe(1);
    const stored = await db
      .prepare("SELECT endpoint, p256dh FROM studio_push_subscriptions WHERE org_id = ?")
      .bind(w.orgId)
      .first<{ endpoint: string; p256dh: string }>();
    expect(stored).toEqual({ endpoint: mine.endpoint, p256dh: mine.keys.p256dh });
    // The owner of the row refreshes it through another spelling and deletes it through a third.
    const refreshed = await call(subs(w.orgId), { token: w.builder.token, body: { ...mine, endpoint: same[0] } });
    expect(refreshed.status).toBe(201);
    expect(await rowCount("org_id = ?", w.orgId)).toBe(1);
    expect((await call(subs(w.orgId), { method: "DELETE", token: w.builder.token, body: { endpoint: same[2] } })).status).toBe(200);
    expect(await rowCount("org_id = ?", w.orgId)).toBe(0);
  });

  it("refuses an expirationTime past the last representable date with 400, not a 500", async () => {
    const w = await world();
    for (const expirationTime of [1e20, 8.64e15 + 1]) {
      const res = await call(subs(w.orgId), { token: w.builder.token, body: { ...(await device()), expirationTime } });
      expect(res.status, String(expirationTime)).toBe(400);
      expect(res.body.error.code).toBe("INVALID_PUSH_SUBSCRIPTION");
    }
    expect(await rowCount("org_id = ?", w.orgId)).toBe(0);
  });

  it("a refused removal of the last owner keeps their push devices", async () => {
    const w = await world();
    expect((await call(subs(w.orgId), { token: w.owner.token, body: await device() })).status).toBe(201);
    const refused = await call(`/api/orgs/${w.orgId}/members/${w.owner.userId}`, { method: "DELETE", token: w.owner.token });
    expect(refused.status, refused.text).not.toBe(200);
    expect(refused.body.error.code).toBe("ORG_LAST_OWNER");
    expect(await rowCount("org_id = ? AND user_id = ?", w.orgId, w.owner.userId)).toBe(1);
  });
});
