// The brick on its own: client ids, redirect addresses, names, pages and one connection's life on a real D1. The same rules
// are attacked end to end, with real sessions, in packages/assembler/test/mcp-oauth.attack.test.ts.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import auth1 from "../../core-auth/migrations/0001_core_auth.sql?raw";
import auth3 from "../../core-auth/migrations/0003_two_factor.sql?raw";
import mw1 from "../../multi-workspace/migrations/0001_multi_workspace.sql?raw";
import mw3 from "../../multi-workspace/migrations/0003_two_factor_rule.sql?raw";
import migration from "../migrations/0001_mcp_oauth.sql?raw";
import { UNNAMED_CLIENT, cleanClientName, isAllowedRedirectUri, issueClient, matchesRedirect, readClient } from "../src/client.ts";
import { base64url, fromBase64url, mac, macMatches, sha256 } from "../src/crypto.ts";
import { authenticateAccessToken, createGrant, endGrantsStatements, exchange, judgeStanding, newGrantId, readStanding, securityStamp } from "../src/grants.ts";
import { singleValues } from "../src/http.ts";
import { html, page } from "../src/page.ts";
import { mcpOAuth } from "../src/index.ts";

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
    expect(cleanClientName("  My   Tool (v2) ")).toBe("My Tool (v2)");
    expect(cleanClientName("<b>x</b>\u202e\u0000https://a.example")).toBe("b x b https a.example");
    expect([...cleanClientName("\u{20000}".repeat(100))].length).toBe(64);
    for (const none of [undefined, 7, "", "<>", "\u200b"]) expect(cleanClientName(none)).toBe(UNNAMED_CLIENT);
  });

  it("a MAC for one use is worthless for another", async () => {
    const value = base64url(await mac(SECRET, "code", ["a", "b"]));
    expect(await macMatches(SECRET, "code", ["a", "b"], value)).toBe(true);
    expect(await macMatches(SECRET, "refresh", ["a", "b"], value)).toBe(false);
    expect(await macMatches(SECRET, "code", ["ab", ""], value)).toBe(false);
  });
});

describe("pages and challenges", () => {
  it("escape what they show and allow the form's answer to go to the one address", () => {
    expect(html`<p title="${`"'<&>`}">${"<b>"}</p>`.text).toBe('<p title="&quot;&#39;&lt;&amp;&gt;">&lt;b&gt;</p>');
    const csp = (target?: string) => page("t", html`x`, 200, target).headers.get("content-security-policy")!;
    expect(csp()).toContain("form-action 'self';");
    expect(csp("https://client.example/cb?a=b;script-src *")).toContain("form-action 'self' https://client.example;");
    expect(csp("http://[::1]:9000/cb")).toContain("form-action 'self' http:;");
  });

  it("a repeated parameter is refused, and the challenge says what is wrong", () => {
    expect(singleValues(new URLSearchParams("a=1&b=2&a=1"))).toBeNull();
    const request = new Request(RESOURCE);
    expect(mcpOAuth.challenge(request, "none")).not.toContain("error=");
    expect(mcpOAuth.challenge(request, "invalid")).toContain('error="invalid_token"');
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
    const more = { stamp: await securityStamp(SECRET, standing), joinedAt: standing.joined_at!, challenge: base64url(await sha256(VERIFIER)) };
    return createGrant(db, SECRET, { ...base, ...more, ...over }, Date.now());
  };
  const redeem = (value: string) => exchange(db, SECRET, { kind: "code", value, clientId: "c", verifier: VERIFIER }, RESOURCE, Date.now());

  it("is made only while the session, the membership and its joining date still stand", async () => {
    expect(await grant({ sessionId: "gone" })).toBeNull();
    expect(await grant({ joinedAt: "2000-01-01 00:00:00" })).toBeNull();
    expect(await grant({ workspaceId: "w2" })).toBeNull();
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

  it("works where the registry has no two-factor rule, and fails closed on a role it does not know", async () => {
    await db.prepare("ALTER TABLE mw_workspaces DROP COLUMN two_factor_rule").run();
    const standing = (await readStanding(db, "u1", "w1"))!;
    expect(judgeStanding(standing)).toEqual({ ok: true, role: "admin" });
    expect(judgeStanding({ ...standing, role: "guest" })).toMatchObject({ ok: false, ends: true });
    expect(judgeStanding({ ...standing, two_factor_rule: "admins" })).toMatchObject({ ok: false, ends: false });
    expect(judgeStanding({ ...standing, role: "member", two_factor_rule: "admins" })).toMatchObject({ ok: true });
  });
});
