// Story 16.9: what the activity log says to whom, on every route that gives it, and how its code for a network address is made.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { sha256Hex } from "@tangebricks/assembler";
import type { D1Like } from "@tangebricks/sdk";
import { withoutPrivateDetails } from "../src/audit-details.ts";
import { recordStudioAuditLog, STUDIO_AUTH_RATE_LIMITS } from "../src/auth.ts";
import { app } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { addressDigest } from "../src/suspensions.ts";
import { joinOrgDirectly } from "./org-member.ts";

const SECRET = "studio-test-better-auth-secret-0123456789abcdef";
const testEnv: StudioApiEnv = { ...(env as unknown as StudioApiEnv), BETTER_AUTH_SECRET: SECRET };
const db = testEnv.STUDIO_DB as D1Like;
const unique = crypto.randomUUID().slice(0, 8);
const project = `privacy-${unique}`;
const invited = `invited-${unique}@example.com`;
const accountOwner = `cloud-${unique}@example.com`;
const HINT = "wxyz";
const IP = "203.0.113.77";

async function call(path: string, token?: string, body?: unknown, ip = IP, settings: StudioApiEnv = testEnv) {
  const headers = new Headers({ "content-type": "application/json", "cf-connecting-ip": ip });
  if (token) headers.set("authorization", `Bearer ${token}`);
  const init = body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) };
  const res = await app.fetch(new Request(`https://example.test${path}`, init), settings);
  const text = await res.text();
  return { status: res.status, text, body: text.startsWith("{") ? (JSON.parse(text) as Record<string, any>) : {} };
}

async function signUp(label: string) {
  // Each from an address of its own, because of the limit on sign-ups.
  const ip = `198.51.100.${Math.floor(Math.random() * 250) + 1}`;
  const res = await call("/api/auth/signup", undefined, { email: `${label}-${unique}@example.com`, password: "MemberPassword123!", displayName: label }, ip);
  expect(res.status, res.text).toBe(201);
  return { token: res.body.token as string, id: res.body.user.id as string };
}

const callers: Record<string, string> = {};
let orgId = "";
let inviteId = "";

beforeAll(async () => {
  const owner = await signUp("owner");
  const org = await call("/api/orgs", owner.token, { name: "Privacy", slug: `privacy-${unique}` });
  orgId = org.body.id as string;
  expect((await call(`/api/orgs/${orgId}/projects`, owner.token, { project })).status).toBe(201);
  callers.owner = owner.token;
  for (const role of ["admin", "builder", "viewer"]) {
    const person = await signUp(role);
    await joinOrgDirectly(db, orgId, person.id, role);
    callers[role] = person.token;
  }
  const token = await call(`/api/orgs/${orgId}/mcp-tokens`, owner.token, {
    projectId: project,
    scopes: ["read", "edit"],
    clientName: `laptop of ${accountOwner}`,
  });
  callers.ownersAgent = token.body.token as string;
  const invite = await call(`/api/orgs/${orgId}/members`, owner.token, { email: invited, role: "viewer" });
  expect(invite.status, invite.text).toBe(202);
  inviteId = invite.body.invite.id as string;
  // The agent's own entry: its name is in the feed as the client.
  await recordStudioAuditLog(db, {
    orgId,
    projectId: project,
    actorType: "agent",
    actorId: token.body.id as string,
    action: "connection.request",
    status: "succeeded",
    details: { app: "stripe" },
  });
  const entry = { orgId, projectId: project, actorType: "human" as const, actorId: owner.id, status: "succeeded" };
  await recordStudioAuditLog(db, {
    ...entry,
    action: "connection.upsert",
    details: { ref: `conn for ${accountOwner}`, app: "stripe", keyHint: `••••${HINT}`, message: `Asked by ${accountOwner}.` },
  });
  await recordStudioAuditLog(db, {
    ...entry,
    action: "token.connect",
    targetRef: accountOwner,
    details: { accountId: "acc_1", accountName: `${accountOwner}'s Account`, tokenLast4: HINT, nested: [{ email: accountOwner }] },
  });
});

const routes = () => [
  `/api/orgs/${orgId}/audit-log`,
  `/api/orgs/${orgId}/audit-logs`,
  `/api/projects/${project}/audit-log`,
  `/api/projects/${project}/audit-logs`,
  `/api/projects/${project}/activity`,
];

describe("who sees what in the activity log", () => {
  it("shows invited addresses, key hints and names of Cloudflare accounts to an owner and an admin", async () => {
    for (const who of ["owner", "admin"]) {
      for (const path of routes()) {
        const res = await call(path, callers[who]);
        expect(res.status, path).toBe(200);
        expect(res.text, `${who} ${path}`).toContain(HINT);
        expect(res.text, `${who} ${path}`).toContain(accountOwner);
      }
      expect((await call(routes()[0]!, callers[who])).text).toContain(invited);
    }
  });

  it("shows everybody else the same entries without them, and an agent too, also one of an owner", async () => {
    for (const who of ["builder", "viewer", "ownersAgent"]) {
      for (const path of routes()) {
        const res = await call(path, callers[who]);
        if (who === "ownersAgent" && path.startsWith("/api/orgs/")) {
          expect(res.status).toBe(403);
          continue;
        }
        expect(res.status, path).toBe(200);
        for (const value of [invited, accountOwner, HINT]) expect(res.text, `${who} ${path}`).not.toContain(value);
        const ids = (text: string) => [...text.matchAll(/"id":"((?:conn_)?audit_[^"]+)"/g)].map((m) => m[1]);
        expect(ids(res.text).length).toBeGreaterThan(0);
        expect(ids(res.text)).toEqual(ids((await call(path, callers.owner)).text));
        expect(res.text).toContain("acc_1");
        expect(res.text).toContain("stripe");
      }
    }
    const seen = (await call(`/api/orgs/${orgId}/audit-logs?action=org.member.invite`, callers.viewer)).body.entries[0];
    expect(seen.metadata).toEqual({ inviteId, role: "viewer" });
    expect(seen.details).toEqual({ inviteId, role: "viewer" });
  });

  it("answers a filter with a value somebody can't see as if nothing were there", async () => {
    for (const value of [invited, accountOwner, HINT]) {
      const q = encodeURIComponent(value);
      expect((await call(`/api/orgs/${orgId}/audit-logs?action=${q}`, callers.viewer)).body.entries).toEqual([]);
      expect((await call(`/api/projects/${project}/activity?author=${q}`, callers.viewer)).body.events).toEqual([]);
    }
    const byName = `/api/projects/${project}/activity?author=${encodeURIComponent(`laptop of ${accountOwner}`)}`;
    expect((await call(byName, callers.owner)).body.events).toHaveLength(1);
    expect((await call(byName, callers.viewer)).body.events).toEqual([]);
  });

  it("takes addresses out of any text and keeps what only looks like one", () => {
    expect(
      withoutPrivateDetails({ a: ["o'brien+x@mail.example.co.uk's Account, <b@xn--bcher-kva.xn--p1ai>"], b: "hono@4.1.2 @tangebricks/sdk", c: null, d: 1 }),
    ).toEqual({
      a: ["(email address) Account, <(email address)>"],
      b: "hono@4.1.2 @tangebricks/sdk",
      c: null,
      d: 1,
    });
    expect(withoutPrivateDetails({ emailVerified: true, tokenLast4: "1" })).toEqual({ emailVerified: true });
    expect(withoutPrivateDetails({ [accountOwner]: 1 })).toEqual({ "(email address)": 1 });
  });
});

describe("the code for a network address", () => {
  const codes = async () =>
    (await db.prepare("SELECT ip_hash AS code FROM studio_audit_logs WHERE org_id = ? AND action = 'org.member.invite'").bind(orgId).all<{ code: string }>())
      .results!;

  it("is made with Studio's own secret, for this purpose only", async () => {
    const [row] = await codes();
    expect(row!.code).toMatch(/^keyed:[0-9a-f]{16}$/);
    const code = row!.code.slice("keyed:".length);
    for (const text of [IP, `px-audit-ip:${IP}`]) expect((await sha256Hex(text)).startsWith(code)).toBe(false);
    expect((await addressDigest(testEnv, IP)).startsWith(code)).toBe(false);
    const invite = (settings: StudioApiEnv, ip: string) =>
      call(`/api/orgs/${orgId}/members`, callers.owner, { email: `more-${crypto.randomUUID().slice(0, 8)}@example.com`, role: "viewer" }, ip, settings);
    await invite(testEnv, IP);
    await invite(testEnv, "203.0.113.78");
    const all = (await codes()).map((r) => r.code);
    expect(all.filter((c) => c === row!.code)).toHaveLength(2);
    expect(new Set(all).size).toBe(2);
    // The same address with another secret has another code.
    await invite({ ...testEnv, BETTER_AUTH_SECRET: `${SECRET}-other` }, IP);
    expect(new Set((await codes()).map((r) => r.code)).size).toBe(3);
  });

  it("is in no answer, not even an owner's", async () => {
    for (const path of routes()) expect((await call(path, callers.owner)).text).not.toMatch(/ip_?hash|keyed:|sha256:local/i);
  });

  it("the counters of the request limits are made with the secret too", async () => {
    const ip = "203.0.113.99";
    await call("/api/auth/login", undefined, { email: accountOwner, password: "not-the-password" }, ip);
    const bucket = STUDIO_AUTH_RATE_LIMITS.loginIp.bucket;
    const { results } = await db.prepare("SELECT key FROM px_rate_limits WHERE key LIKE ?").bind(`${bucket}:%`).all<{ key: string }>();
    const keys = results!.map((r) => r.key);
    expect(keys).toContain(`${bucket}:${await sha256Hex(JSON.stringify(["rate-limit", SECRET, `ip:${ip}`]))}`);
    expect(keys).not.toContain(`${bucket}:${await sha256Hex(`ip:${ip}`)}`);
  });
});
