// The brick on its own: client ids, redirect addresses, names, pages and one connection's life on a real D1. The same rules
// are attacked end to end, with real sessions, in packages/assembler/test/mcp-oauth.attack.test.ts.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { PX_RATE_LIMITS_DDL, applyMigration, createAppMcpHandler } from "@tangebricks/sdk";
import type { AppMcpOAuth, D1Like } from "@tangebricks/sdk";
import auth1 from "../../core-auth/migrations/0001_core_auth.sql?raw";
import auth3 from "../../core-auth/migrations/0003_two_factor.sql?raw";
import mw1 from "../../multi-workspace/migrations/0001_multi_workspace.sql?raw";
import mw3 from "../../multi-workspace/migrations/0003_two_factor_rule.sql?raw";
import migration from "../migrations/0001_mcp_oauth.sql?raw";
import { UNNAMED_CLIENT, cleanClientName, isAllowedRedirectUri, issueClient, matchesRedirect, readClient } from "../src/client.ts";
import { base64url, fromBase64url, mac, macMatches, sha256 } from "../src/crypto.ts";
import { authenticateAccessToken, createGrant, endGrantsStatements, exchange, judgeStanding, newGrantId, readStanding } from "../src/grants.ts";
import { singleValues } from "../src/http.ts";
import { html, page } from "../src/page.ts";
import { mcpOAuth, mcpOAuthIdentity } from "../src/index.ts";

const db = env.DB as unknown as D1Like;
const SECRET = "test-only-mcp-oauth-secret-0123456789abcdef";
const RESOURCE = "https://app.example/mcp";
const REDIRECT = "https://client.example/cb";

describe("clients", () => {
  it("only https, or http on this computer, in the exact spelling a browser uses", () => {
    for (const ok of [
      REDIRECT,
      "https://client.example",
      "https://client.example/cb?x=1",
      "http://127.0.0.1:9000/cb",
      "http://localhost/cb",
      "http://[::1]:1/cb",
    ])
      expect(isAllowedRedirectUri(ok), ok).toBe(true);
    for (const bad of [
      "http://client.example/cb",
      "ftp://client.example/",
      "app:/cb",
      "https://a@client.example/",
      "https://client.example/#f",
      "https://client.example:443/cb",
      "https://ex\u00e4mple.example/",
      "http://0x7f.1/cb",
      " https://client.example/",
    ])
      expect(isAllowedRedirectUri(bad), bad).toBe(false);
  });

  it("matches exactly; only the port of a loopback address may differ", () => {
    expect(matchesRedirect([REDIRECT], REDIRECT)).toBe(true);
    expect(matchesRedirect([REDIRECT], `${REDIRECT}?x=1`)).toBe(false);
    expect(matchesRedirect(["https://client.example:1/cb"], "https://client.example:2/cb")).toBe(false);
    expect(matchesRedirect(["http://127.0.0.1/cb"], "http://127.0.0.1:5000/cb")).toBe(true);
    expect(matchesRedirect(["http://127.0.0.1/cb"], "http://127.0.0.1:5000/other")).toBe(false);
    expect(matchesRedirect(["http://127.0.0.1/cb"], "http://localhost:5000/cb")).toBe(false);
  });

  it("a client id cannot be changed, made up, or used under another secret", async () => {
    const { id } = await issueClient(SECRET, "Tool", [REDIRECT], 0);
    expect(await readClient(SECRET, id)).toEqual({ id, name: "Tool", redirectUris: [REDIRECT] });
    const [payload, signature] = id.split(".") as [string, string];
    const changed = base64url(new TextEncoder().encode(new TextDecoder().decode(fromBase64url(payload)!).replace("client.example", "evil.example")));
    for (const bad of [`${changed}.${signature}`, payload, `${payload}.`, `${id}.x`, `${id}=`, "", undefined, "x".repeat(3000)])
      expect(await readClient(SECRET, bad)).toBeNull();
    expect(await readClient(`${SECRET}2`, id)).toBeNull();
  });

  it("a name is letters, digits and simple punctuation", () => {
    expect(cleanClientName("  My   Tool v2.1 (verified) ")).toBe("My Tool v2.1 verified");
    expect(cleanClientName("<b>x</b>\u202e\u0000https://a.example")).toBe("b x b https a.example");
    expect([...cleanClientName("\u{20000}".repeat(100))].length).toBe(64);
    for (const none of [undefined, 7, "", "<>", "\u200b", "\u1160", "\u115f\u3164", "\uffa0"]) expect(cleanClientName(none)).toBe(UNNAMED_CLIENT);
  });

  it("a MAC for one use is worthless for another", async () => {
    const value = base64url(await mac(SECRET, "code", ["a", "b"]));
    expect(await macMatches(SECRET, "code", ["a", "b"], value)).toBe(true);
    expect(await macMatches(SECRET, "refresh", ["a", "b"], value)).toBe(false);
    expect(await macMatches(SECRET, "code", ["ab", ""], value)).toBe(false);
  });
});

describe("pages and challenges", () => {
  it("escape what they show, send a form to the app only, and leave by themselves without a referrer", async () => {
    expect(html`<p title="${`"'<&>`}">${"<b>"}</p>`.text).toBe('<p title="&quot;&#39;&lt;&amp;&gt;">&lt;b&gt;</p>');
    const stays = page("t", html`x`);
    const leaves = page("t", html`x`, 200, `https://client.example/cb?a="b;c&d=1`);
    for (const res of [stays, leaves]) {
      expect(res.headers.get("content-security-policy")).toContain("form-action 'self';");
      expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect([stays.headers.get("referrer-policy"), leaves.headers.get("referrer-policy")]).toEqual(["same-origin", "no-referrer"]);
    expect(await stays.text()).not.toContain("http-equiv");
    expect(await leaves.text()).toContain('<meta http-equiv="refresh" content="0;url=https://client.example/cb?a=&quot;b;c&amp;d=1" />');
  });

  it("a repeated parameter is refused, and the challenge says what is wrong", () => {
    expect(singleValues(new URLSearchParams("a=1&b=2&a=1"))).toBeNull();
    const request = new Request(RESOURCE);
    expect(mcpOAuth.challenge(request, "none")).not.toContain("error=");
    expect(mcpOAuth.challenge(request, "invalid")).toContain('error="invalid_token"');
  });

  it("the metadata is not given over plain http, except on this computer", () => {
    for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-authorization-server"]) {
      const status = (origin: string) => mcpOAuth.metadata(new Request(`${origin}${path}`)).status;
      for (const ok of ["https://app.example", "http://localhost:8787", "http://127.0.0.1:8787", "http://[::1]:8787"]) expect(status(ok), ok).toBe(200);
      for (const bad of ["http://app.example", "http://localhost.app.example", "http://127.0.0.1.app.example"]) expect(status(bad), bad).toBe(400);
    }
  });
});

describe("one connection", () => {
  const VERIFIER = "v".repeat(50);
  beforeEach(async () => {
    for (const table of ["mcpo_grants", "two_factor", "session", "account", "verification", "user", "mw_invites", "mw_members", "mw_workspaces"])
      await db.prepare(`DROP TABLE IF EXISTS "${table}"`).run();
    for (const sql of [auth1, auth3, mw1, mw3, migration]) await applyMigration(db, sql);
    const now = new Date().toISOString();
    const later = new Date(Date.now() + 1e7).toISOString();
    await db
      .prepare(`INSERT INTO "user" ("id","name","email","emailVerified","createdAt","updatedAt") VALUES ('u1','A','a@example.test',1,?,?)`)
      .bind(now, now)
      .run();
    await db
      .prepare(`INSERT INTO "session" ("id","expiresAt","token","createdAt","updatedAt","userId") VALUES ('s1',?,'t',?,?,'u1')`)
      .bind(later, now, now)
      .run();
    await db.prepare("INSERT INTO mw_workspaces (id, name, owner_id) VALUES ('w1','W','u1')").run();
    await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES ('w1','u1','owner')").run();
  });

  const grant = async (over: Partial<Parameters<typeof createGrant>[2]> = {}) => {
    const standing = (await readStanding(db, "u1", "w1"))!;
    const base = {
      id: newGrantId(),
      workspaceId: "w1",
      userId: "u1",
      sessionId: "s1",
      clientId: "c",
      clientName: "Tool",
      redirectUri: REDIRECT,
      scope: "read" as const,
      role: "admin" as const,
      resource: RESOURCE,
    };
    const more = { standing, challenge: base64url(await sha256(VERIFIER)) };
    return createGrant(db, SECRET, { ...base, ...more, ...over }, Date.now());
  };
  const redeem = (value: string) => exchange(db, SECRET, { kind: "code", value, clientId: "c", verifier: VERIFIER }, RESOURCE, Date.now());

  it("is made only while the session, the membership and its joining date still stand", async () => {
    expect(await grant({ sessionId: "gone" })).toBeNull();
    const standing = (await readStanding(db, "u1", "w1"))!;
    for (const other of [{ joined_at: "2000-01-01 00:00:00" }, { password: "another" }, { email: "other@example.com" }, { two_factor_at: "2026-01-01" }])
      expect(await grant({ standing: { ...standing, ...other } })).toBeNull();
    expect(await grant({ workspaceId: "w2" })).toBeNull();
    await db
      .prepare(`UPDATE "session" SET "expiresAt" = ?`)
      .bind(new Date(Date.now() - 1000).toISOString())
      .run();
    expect(await grant()).toBeNull();
    await db
      .prepare(`UPDATE "session" SET "expiresAt" = ?`)
      .bind(new Date(Date.now() + 1e7).toISOString())
      .run();
    expect(await grant()).toMatch(/^mcpac_mcpg_/);
  });

  it("gives an owner's app the admin role at most, and ends with the session it was made in", async () => {
    const got = await redeem((await grant())!);
    if (!got.ok) throw new Error(got.description);
    const use = () => authenticateAccessToken(db, SECRET, got.tokens.accessToken, RESOURCE, Date.now());
    expect(await use()).toMatchObject({ ok: true, role: "admin" });
    expect(await authenticateAccessToken(db, SECRET, got.tokens.accessToken, "https://other.example/mcp", Date.now())).toMatchObject({
      ok: false,
      status: 401,
    });
    await db.batch(endGrantsStatements(db, "u2", { allBut: "x" }));
    await db.batch(endGrantsStatements(db, "u1", { allBut: "s1" }));
    expect(await use()).toMatchObject({ ok: true });
    await db.batch(endGrantsStatements(db, "u1", { only: "s1" }));
    expect(await use()).toMatchObject({ ok: false, status: 401 });
  });

  it("inside the app a read connection still cannot write, even if the MCP handler let it", async () => {
    await db.prepare("DROP TABLE IF EXISTS px_rate_limits").run();
    await applyMigration(db, PX_RATE_LIMITS_DDL);
    const vars = { ...(env as unknown as Record<string, unknown>), MCP_OAUTH_SECRET: SECRET };
    const app = new Hono().use("/api/*", mcpOAuthIdentity as never).all("/api/things", (c) => c.json({ reached: true }));
    // The real authentication, but with a caller that claims every method.
    const careless: AppMcpOAuth = {
      ...mcpOAuth,
      authenticate: async (...args) => {
        const got = await mcpOAuth.authenticate(...args);
        return got.ok ? { ok: true, caller: { ...got.caller, allowsMethod: () => true } } : got;
      },
    };
    const tool = (name: string, method: "GET" | "POST") => ({
      name,
      description: name,
      method,
      path: "/api/things",
      pathParams: [],
      queryParams: [],
      body: "none" as const,
      readOnly: method === "GET",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    });
    const handler = createAppMcpHandler({
      tools: [tool("read_things", "GET"), tool("write_things", "POST")],
      authenticate: async () => ({ ok: false, status: 401, code: "NO", message: "no keys here" }),
      oauth: careless,
      audit: { record: async () => undefined },
      dispatch: (request, bindings) => app.fetch(request, bindings as never),
    });
    const got = await redeem((await grant({ scope: "read" }))!);
    if (!got.ok) throw new Error(got.description);
    const call = async (name: string) => {
      const raw = new Request(RESOURCE, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${got.tokens.accessToken}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name } }),
      });
      return (await handler({ req: { raw }, env: vars })).text();
    };
    expect(await call("read_things")).toContain("reached");
    const refused = await call("write_things");
    expect(refused).toContain("INSUFFICIENT_SCOPE");
    expect(refused).not.toContain("reached");
  });

  it("works where the registry has no two-factor rule, and fails closed on a role it does not know", async () => {
    await db.prepare("ALTER TABLE mw_workspaces DROP COLUMN two_factor_rule").run();
    const standing = (await readStanding(db, "u1", "w1"))!;
    expect(judgeStanding(standing)).toEqual({ ok: true, role: "admin" });
    // An app's own member view may have no joining date: the connection then follows the current membership.
    await db.prepare("ALTER TABLE mw_members RENAME TO own_members").run();
    await db.prepare("CREATE VIEW mw_members AS SELECT workspace_id, user_id, role, NULL AS joined_at FROM own_members").run();
    expect((await redeem((await grant())!)).ok).toBe(true);
    await db.prepare("DROP VIEW mw_members").run();
    await db.prepare("DROP TABLE own_members").run();
    expect(judgeStanding({ ...standing, role: "guest" })).toMatchObject({ ok: false, ends: true });
    expect(judgeStanding({ ...standing, two_factor_rule: "admins" })).toMatchObject({ ok: false, ends: false });
    expect(judgeStanding({ ...standing, role: "member", two_factor_rule: "admins" })).toMatchObject({ ok: true });
  });
});
