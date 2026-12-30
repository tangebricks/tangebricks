// Story 16.2: how many round trips Studio's busiest routes make to STUDIO_DB, and the proof that making fewer of them left
// nothing stale. Only "this database's tables are in place" is remembered between requests; a session, a role, a
// membership, a token or a project is read again by every request.
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { app, ensureStudioD1Schema } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { recordStudioAuditLog } from "../src/auth.ts";
import { signInTestHuman } from "./human-session.ts";
import { ensureTestProjectToken } from "./project-token.ts";
import { countRoundTrips } from "./round-trip-counter.ts";

const rawEnv = env as unknown as StudioApiEnv & { SANDBOX_DB_A: D1Like; SANDBOX_DB_B: D1Like };
const PASSWORD = "Password12345!";

/**
 * A Studio isolate of its own over `real`: a fresh binding object, so it starts with nothing remembered, as another
 * isolate on the same database does.
 */
function isolate(real: D1Like = rawEnv.STUDIO_DB as D1Like) {
  const counted = countRoundTrips(real);
  const isolateEnv = { ...rawEnv, STUDIO_DB: counted.db } as unknown as StudioApiEnv;
  const call = async (path: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) => {
    counted.reset();
    const res = await app.request(
      path,
      {
        method: init.method ?? (init.body === undefined ? "GET" : "POST"),
        headers: { ...init.headers, ...(init.body === undefined ? {} : { "content-type": "application/json" }) },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      },
      isolateEnv,
    );
    const text = await res.text();
    let body: any = null;
    try {
      body = JSON.parse(text);
    } catch {
      // not JSON
    }
    return { status: res.status, body, text, trips: [...counted.trips] };
  };
  return { ...counted, env: isolateEnv, call };
}

const slug = (label: string) => `rt-${label}-${crypto.randomUUID().slice(0, 8)}`;

async function signUp(call: ReturnType<typeof isolate>["call"], label: string) {
  const email = `${slug(label)}@example.test`;
  const res = await call("/api/auth/signup", { body: { email, password: PASSWORD, name: label } });
  expect(res.status, res.text).toBe(201);
  return { email, userId: res.body.user.id as string, headers: { authorization: `Bearer ${res.body.token as string}` } };
}

describe("round-trip budgets (story 16.2)", () => {
  // A person's session on a warm isolate. The schema comparison rides on a bearer request's token lookup and is a trip of its own with a cookie, so both cost the same.
  const BUDGETS: Array<[path: string, budget: number]> = [
    ["/api/auth/me", 5],
    ["/api/projects", 5],
    ["/api/projects/:project", 10],
    ["/api/projects/:project/revisions", 5],
    ["/api/projects/:project/proposals", 6],
    ["/api/projects/:project/approvals", 6],
    ["/api/projects/:project/activity", 10],
    ["/api/projects/:project/environments", 8],
    ["/api/projects/:project/secrets", 11],
    ["/api/projects/:project/connections", 10],
    ["/api/projects/:project/runs", 6],
    ["/api/projects/:project/sandbox", 7],
    ["/api/orgs/:orgId/members", 7],
    ["/api/orgs/:orgId/mcp-tokens", 6],
    ["/api/me/invites", 5],
  ];

  test("a warm isolate stays within each route's budget, and no request runs schema statements", async () => {
    const project = slug("budget");
    const human = await signInTestHuman(rawEnv, "budget", "owner", project);
    const studio = isolate();
    expect((await studio.call("/api/auth/me", { headers: human.headers })).status).toBe(200);
    // Once ever per database, the audit log's triggers and the runtime package's connections index are made by the first
    // request that needs them; the request after that sees a changed schema and runs the step once more.
    await studio.call(`/api/projects/${project}/connections`, { headers: human.headers });
    await studio.call("/api/auth/me", { headers: human.headers });

    const over: string[] = [];
    for (const [route, budget] of BUDGETS) {
      const path = route.replace(":project", project).replace(":orgId", human.orgId);
      const res = await studio.call(path, { headers: human.headers });
      expect(res.status, `${route}: ${res.text}`).toBe(200);
      // The counter really is in the path: every one of these reads the session, the user and the session's expiry.
      expect(res.trips.length, route).toBeGreaterThanOrEqual(4);
      if (res.trips.length > budget) over.push(`${route}: ${res.trips.length} > ${budget}\n  ${res.trips.join("\n  ")}`);
      // The runtime package's own connections table check (2 statements, two routes) is counted above but is not Studio's step.
      expect(res.trips.filter((sql) => /\b(CREATE|ALTER) |PRAGMA/i.test(sql) && !/px_connections/.test(sql))).toEqual([]);
    }
    expect(over).toEqual([]);

    // The browser's way in: the same session as a cookie.
    const { email } = await signUp(studio.call, "cookie");
    const login = await app.request(
      "/api/auth/login",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: PASSWORD }) },
      studio.env,
    );
    const me = await studio.call("/api/auth/me", { headers: { cookie: (login.headers.get("set-cookie") ?? "").split(";")[0]! } });
    expect(me.status).toBe(200);
    expect(me.trips.length).toBeLessThanOrEqual(5);
  });

  test("a project load that has to look up its bound connections stays within 10", async () => {
    const human = await signInTestHuman(rawEnv, "needs", "owner");
    const studio = isolate();
    const project = slug("needs");
    const created = await studio.call("/api/projects", {
      headers: human.headers,
      body: { orgId: human.orgId, slug: project, templateId: "stripe-discord-ops" },
    });
    expect(created.status, created.text).toBe(201);
    const res = await studio.call(`/api/projects/${project}`, { headers: human.headers });
    expect(res.status).toBe(200);
    expect(res.trips.some((sql) => sql.startsWith("BATCH(3) SELECT ref FROM studio_secret_vault"))).toBe(true);
    expect(res.trips.length).toBeLessThanOrEqual(10);
    expect(res.trips).toHaveLength(6);
  });

  test("an MCP token's requests: /me in 1 round trip and a project load in 2, once its use is recorded", async () => {
    const project = slug("token");
    const token = await ensureTestProjectToken(rawEnv, project);
    const studio = isolate();
    await studio.call("/api/auth/me", { headers: token.headers });
    expect((await studio.call("/api/auth/me", { headers: token.headers })).trips).toHaveLength(1);
    const load = await studio.call(`/api/projects/${project}`, { headers: token.headers });
    expect(load.status).toBe(200);
    expect(load.trips).toHaveLength(2);
  });

  test("the first request of an isolate checks the schema once, in at most 19 round trips on top of its own", async () => {
    const human = await signInTestHuman(rawEnv, "cold", "owner");
    const cold = await isolate().call("/api/auth/me", { headers: human.headers });
    expect(cold.status).toBe(200);
    expect(cold.trips.length).toBeLessThanOrEqual(5 + 19);
  });
});

describe("what an isolate remembers about a database (story 16.2)", () => {
  afterEach(() => void vi.restoreAllMocks());

  test("two databases in one isolate do not share it: the second, empty one still gets its tables", async () => {
    const first = isolate(rawEnv.SANDBOX_DB_A);
    const second = isolate(rawEnv.SANDBOX_DB_B);
    await signUp(first.call, "db-a");
    const other = await signUp(second.call, "db-b");
    expect((await second.call("/api/auth/me", { headers: other.headers })).status).toBe(200);
    // And a session of one is nothing to the other.
    expect((await first.call("/api/auth/me", { headers: other.headers })).status).toBe(401);
  });

  test("a half-migrated database is completed by an isolate that has not checked it", async () => {
    const real = rawEnv.STUDIO_DB as D1Like;
    const human = await signInTestHuman(rawEnv, "half", "owner"); // before the drops: this binding would repair them itself
    await real.prepare("ALTER TABLE projects DROP COLUMN display_name").run();
    await real.prepare("ALTER TABLE deploy_tokens DROP COLUMN pending_at").run();
    await real.prepare("DROP TABLE studio_push_sends").run();
    const res = await isolate().call("/api/projects", { headers: human.headers });
    expect(res.status, res.text).toBe(200);
    await real.prepare("SELECT pending_at FROM deploy_tokens LIMIT 1").all();
    await real.prepare("SELECT sent_at FROM studio_push_sends LIMIT 1").all();
  });

  test("a step that fails leaves the database unmarked, and the next request tries it again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const real = rawEnv.STUDIO_DB as D1Like;
    await ensureStudioD1Schema(real);
    let failing = true;
    const flaky = new Proxy(real as object, {
      get(target, key) {
        const value = Reflect.get(target, key, target) as unknown;
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (failing && key === "prepare" && /px_rate_limits/.test(String(args[0]))) {
            return { run: () => Promise.reject(new Error("D1_ERROR: database is locked")) };
          }
          return value.apply(target, args) as unknown;
        };
      },
    }) as unknown as D1Like;
    await ensureStudioD1Schema(flaky);
    const incomplete = countRoundTrips(flaky);
    await ensureStudioD1Schema(incomplete.db);
    incomplete.reset();
    await ensureStudioD1Schema(incomplete.db);
    expect(incomplete.trips.length).toBeGreaterThan(1);
    failing = false;
    await ensureStudioD1Schema(incomplete.db);
    incomplete.reset();
    await ensureStudioD1Schema(incomplete.db);
    expect(incomplete.trips).toHaveLength(1); // complete now: the comparison only
  });

  test("tables and columns lost under a running isolate (a restore) are back on the very next request", async () => {
    const real = rawEnv.STUDIO_DB as D1Like;
    const studio = isolate();
    const person = await signUp(studio.call, "restore");
    expect((await studio.call("/api/auth/me", { headers: person.headers })).status).toBe(200);

    await real.prepare("ALTER TABLE projects DROP COLUMN display_name").run();
    expect((await studio.call("/api/projects", { headers: person.headers })).status).toBe(200);
    await real.prepare("DROP TABLE studio_mcp_tokens").run();
    expect((await studio.call("/api/auth/me", { headers: person.headers })).status).toBe(200);

    // The login limiter has its table again, and counts.
    await real.prepare("DROP TABLE px_rate_limits").run();
    expect((await studio.call("/api/auth/login", { body: { email: person.email, password: PASSWORD } })).status).toBe(200);
    const counted = await real.prepare("SELECT TOTAL(count) AS n FROM px_rate_limits").first<{ n: number }>();
    expect(counted?.n).toBe(2); // one by IP, one by account
  });

  test("overlapping requests each compare the schema for themselves", async () => {
    const human = await signInTestHuman(rawEnv, "overlap", "owner");
    const studio = isolate();
    await studio.call("/api/auth/me", { headers: human.headers });
    studio.reset();
    const headers = human.headers;
    const answers = await Promise.all([1, 2, 3].map(async () => await app.request("/api/auth/me", { headers }, studio.env)));
    expect(answers.map((r) => r.status)).toEqual([200, 200, 200]);
    // Each one's first read is the batch that carries the comparison.
    expect(studio.trips.filter((sql) => sql.startsWith("BATCH(2) SELECT COUNT(*) AS n"))).toHaveLength(3);
    expect(studio.trips).toHaveLength(15);
  });

  test("an audit row is written even when its table was lost since the isolate checked", async () => {
    const real = rawEnv.STUDIO_DB as D1Like;
    const studio = isolate();
    await ensureStudioD1Schema(studio.db);
    await real.prepare("DROP TABLE studio_audit_log").run();
    const orgId = slug("audit");
    await recordStudioAuditLog(studio.db, { orgId, actorType: "human", actorId: "u1", action: "test.audit", status: "succeeded" } as never);
    for (const table of ["studio_audit_log", "studio_audit_logs"]) {
      const row = await real.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE org_id = ?`).bind(orgId).first<{ n: number }>();
      expect(row?.n, table).toBe(1);
    }
  });
});

describe("nothing is stale: each change made on one isolate holds on another's very next request (story 16.2)", () => {
  // `warm` has already answered this caller, so anything it kept would show; `other` makes the change.
  async function world(label: string) {
    const other = isolate();
    const warm = isolate();
    const owner = await signUp(other.call, `${label}-owner`);
    const org = await other.call("/api/orgs", { headers: owner.headers, body: { name: slug(label) } });
    expect(org.status, org.text).toBe(201);
    const orgId = (org.body.org?.id ?? org.body.id) as string;
    const project = slug(label);
    const created = await other.call(`/api/orgs/${orgId}/projects`, { headers: owner.headers, body: { project } });
    expect(created.status, created.text).toBe(201);
    const member = await signUp(other.call, `${label}-member`);
    await rawEnv.STUDIO_DB.prepare("INSERT INTO studio_org_members (org_id, user_id, role, created_at) VALUES (?, ?, 'builder', ?)")
      .bind(orgId, member.userId, new Date().toISOString())
      .run();
    const load = (headers: Record<string, string>) => warm.call(`/api/projects/${project}`, { headers });
    expect((await load(member.headers)).status).toBe(200);
    expect((await load(owner.headers)).status).toBe(200);
    return { other, warm, owner, member, orgId, project, load };
  }

  const rename = (w: Awaited<ReturnType<typeof world>>) =>
    w.warm.call(`/api/projects/${w.project}`, { method: "PATCH", headers: w.member.headers, body: { displayName: "Renamed" } });

  test("sign-out", async () => {
    const w = await world("signout");
    expect((await w.other.call("/api/auth/logout", { method: "POST", headers: w.member.headers })).status).toBe(200);
    expect((await w.load(w.member.headers)).status).toBe(401);
    expect((await w.warm.call("/api/auth/me", { headers: w.member.headers })).status).toBe(401);
  });

  test("a session revoked from another device, and one whose stored expiry has passed", async () => {
    const w = await world("revoke");
    const second = await w.other.call("/api/auth/login", { body: { email: w.member.email, password: PASSWORD } });
    const headers = { authorization: `Bearer ${second.body.token as string}` };
    expect((await w.load(headers)).status).toBe(200);
    const revoked = await w.other.call("/api/auth/revoke-other-sessions", { method: "POST", headers: w.member.headers, body: {} });
    expect(revoked.status, revoked.text).toBe(200);
    expect((await w.load(headers)).status).toBe(401);

    expect((await w.load(w.member.headers)).status).toBe(200);
    await rawEnv.STUDIO_DB.prepare('UPDATE "session" SET "expiresAt" = ? WHERE "userId" = ?')
      .bind(new Date(Date.now() - 1000).toISOString(), w.member.userId)
      .run();
    expect((await w.load(w.member.headers)).status).toBe(401);
  });

  test("a role change: a builder made viewer can still read and can no longer write", async () => {
    const w = await world("role");
    expect((await rename(w)).status).toBe(200);
    const changed = await w.other.call(`/api/orgs/${w.orgId}/members/${w.member.userId}`, {
      method: "PATCH",
      headers: w.owner.headers,
      body: { role: "viewer" },
    });
    expect(changed.status, changed.text).toBe(200);
    expect((await rename(w)).status).toBe(403);
    expect((await w.load(w.member.headers)).status).toBe(200);
    const me = await w.warm.call("/api/auth/me", { headers: w.member.headers });
    expect((me.body.orgs as Array<{ id: string; role: string }>).find((o) => o.id === w.orgId)?.role).toBe("viewer");
  });

  test("member removal, for the member's session and for a token they own", async () => {
    const w = await world("remove");
    const issued = await w.other.call(`/api/orgs/${w.orgId}/mcp-tokens`, {
      headers: w.owner.headers,
      body: { clientName: "agent", projectId: w.project, scopes: ["read"] },
    });
    expect(issued.status, issued.text).toBe(201);
    const agent = { authorization: `Bearer ${issued.body.token as string}` };
    expect((await w.load(agent)).status).toBe(200);
    // The token's owner loses their membership row only, so the refusal comes from the role read, not from revoked_at.
    await rawEnv.STUDIO_DB.prepare("DELETE FROM studio_org_members WHERE org_id = ? AND user_id = ?").bind(w.orgId, w.owner.userId).run();
    expect((await w.load(agent)).status).toBe(401);
    await rawEnv.STUDIO_DB.prepare("INSERT INTO studio_org_members (org_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)")
      .bind(w.orgId, w.owner.userId, new Date().toISOString())
      .run();

    const removed = await w.other.call(`/api/orgs/${w.orgId}/members/${w.member.userId}`, { method: "DELETE", headers: w.owner.headers });
    expect(removed.status, removed.text).toBe(200);
    expect((await w.load(w.member.headers)).status).toBe(403);
  });

  test("token revocation", async () => {
    const w = await world("tokenrevoke");
    const issued = await w.other.call(`/api/orgs/${w.orgId}/mcp-tokens`, {
      headers: w.owner.headers,
      body: { clientName: "agent", projectId: w.project, scopes: ["read"] },
    });
    const agent = { authorization: `Bearer ${issued.body.token as string}` };
    expect((await w.load(agent)).status).toBe(200);
    const list = await w.other.call(`/api/orgs/${w.orgId}/mcp-tokens`, { headers: w.owner.headers });
    const tokenId = ((list.body.tokens ?? []) as Array<{ id?: string; tokenId?: string }>).map((t) => t.id ?? t.tokenId)[0];
    const revoked = await w.other.call(`/api/orgs/${w.orgId}/mcp-tokens/${tokenId}`, { method: "DELETE", headers: w.owner.headers });
    expect(revoked.status, revoked.text).toBe(200);
    const after = await w.load(agent);
    expect(after.status).toBe(401);
    expect(after.body.error.code).toBe("REVOKED_MCP_TOKEN");
  });

  test("project deletion", async () => {
    const w = await world("delete");
    const deleted = await w.other.call(`/api/projects/${w.project}`, { method: "DELETE", headers: w.owner.headers, body: { confirmProject: w.project } });
    expect(deleted.status, deleted.text).toBe(200);
    expect((await w.load(w.member.headers)).status).toBe(404);
    expect((await w.load(w.owner.headers)).status).toBe(404);
  });

  // The changes above go through this isolate's own handlers, which could clear a cache of their own. These go straight
  // to the database, as another isolate's would, so anything kept in this one's memory would show.
  test("changes made straight in the database hold on the next request", async () => {
    const w = await world("direct");
    const db = rawEnv.STUDIO_DB;
    const issued = await w.other.call(`/api/orgs/${w.orgId}/mcp-tokens`, {
      headers: w.owner.headers,
      body: { clientName: "agent", projectId: w.project, scopes: ["read", "edit"] },
    });
    const agent = { authorization: `Bearer ${issued.body.token as string}` };
    const write = () => w.warm.call(`/api/projects/${w.project}/ops`, { headers: agent, body: { baseRevision: 0, ops: [], mode: "apply" } });
    const refusedForRole = async () => {
      const res = await write();
      return res.status === 403 && res.body.error?.code === "FORBIDDEN_ROLE";
    };
    expect(await refusedForRole()).toBe(false);
    expect((await rename(w)).status).toBe(200);
    const setRole = (role: string, userId: string) =>
      db.prepare("UPDATE studio_org_members SET role = ? WHERE org_id = ? AND user_id = ?").bind(role, w.orgId, userId).run();

    await setRole("viewer", w.member.userId);
    expect((await rename(w)).status).toBe(403);
    // A token acts with its owner's role as it is now.
    await setRole("viewer", w.owner.userId);
    expect(await refusedForRole()).toBe(true);
    await setRole("owner", w.owner.userId);
    expect(await refusedForRole()).toBe(false);

    await db.prepare("UPDATE studio_mcp_tokens SET revoked_at = ? WHERE project_id = ?").bind(new Date().toISOString(), w.project).run();
    expect((await w.load(agent)).body.error.code).toBe("REVOKED_MCP_TOKEN");

    await db.prepare("DELETE FROM studio_org_members WHERE org_id = ? AND user_id = ?").bind(w.orgId, w.member.userId).run();
    const removed = await w.load(w.member.headers);
    expect(removed.status).toBe(403);
    expect(removed.body.error.code).toBe("FORBIDDEN_ORG");

    await db.prepare("DELETE FROM projects WHERE project_id = ?").bind(w.project).run();
    expect((await w.load(w.owner.headers)).status).toBe(404);

    await db.prepare('DELETE FROM "session" WHERE "userId" = ?').bind(w.owner.userId).run();
    expect((await w.warm.call("/api/auth/me", { headers: w.owner.headers })).status).toBe(401);
  });

  test("/api/auth/me gives a person with no organization their personal one in the same answer", async () => {
    const studio = isolate();
    const person = await signUp(studio.call, "personal");
    await rawEnv.STUDIO_DB.prepare("DELETE FROM studio_org_members WHERE user_id = ?").bind(person.userId).run();
    const me = await studio.call("/api/auth/me", { headers: person.headers });
    expect((me.body.orgs as Array<{ id: string; role: string }>).map((o) => [o.id, o.role])).toEqual([[`org_personal_${person.userId}`, "owner"]]);
  });
});
