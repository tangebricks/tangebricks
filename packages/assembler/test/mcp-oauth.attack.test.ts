// Story 14.10: OAuth sign-in for an app's own /mcp, attacked on a real assembled app (out/mcp-oauth) in workerd, with real
// core-auth sessions and workspaces. Alice owns workspace A, Bob owns B. Each test tries to get, keep or widen access.
import { beforeEach, describe, expect, test } from "vitest";
import {
  ORIGIN,
  REDIRECT,
  RESOURCE,
  answer,
  as,
  authorizeParams,
  callTool,
  codeFrom,
  connect,
  consent,
  count,
  db,
  freshApp,
  hiddenFields,
  join,
  leavesTo,
  mcp,
  newClient,
  openConsent,
  pkce,
  postForm,
  recordedEndings,
  redeem,
  refresh,
  register,
  run,
  send,
  signIn,
  signUp,
  testEnv,
  works,
} from "./support/mcp-oauth-app.ts";
import type { Person } from "./support/mcp-oauth-app.ts";

let alice: Person;
let bob: Person;
let wsA = "";
let wsB = "";
beforeEach(async () => {
  expect.hasAssertions();
  ({ alice, bob, wsA, wsB } = await freshApp());
});

describe("discovery and registration", () => {
  test("a 401 names the metadata, which names this app; API keys keep working", async () => {
    const none = await mcp(null, "tools/list");
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
    const resource = (await (await send("/.well-known/oauth-protected-resource/mcp")).json()) as Record<string, unknown>;
    expect(resource).toMatchObject({ resource: RESOURCE, authorization_servers: [ORIGIN] });
    const server = (await (await send("/.well-known/oauth-authorization-server")).json()) as Record<string, unknown>;
    expect(server).toMatchObject({ issuer: ORIGIN, code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] });
    const key = (await (await as(alice, "/api/api-keys", { method: "POST", ws: wsA, body: { name: "k" } })).json()) as { rawKey: string };
    expect(await works(key.rawKey)).toBe(200);
  });

  test("registration stores nothing, and refuses unsafe addresses", async () => {
    const tables = async () =>
      JSON.stringify((await db.prepare('SELECT (SELECT COUNT(*) FROM mcpo_grants) AS g, (SELECT COUNT(*) FROM "user") AS u').all()).results);
    const before = await tables();
    for (const uri of [
      "http://evil.example/cb",
      "javascript:alert(1)",
      "data:text/html,x",
      "cursor://anysphere/cb",
      "com.example.app:/cb",
      "https://user:pw@client.example/cb",
      "https://client.example/cb#x",
      "https://client.example\\@evil.example/",
      "https://CLIENT.example/cb",
      "http://127.1/cb",
      "http://localhost.evil.example/cb",
      "https://client.example/a/../b",
      "//client.example",
      "https://a;script-src.example/cb",
      "https://a,b.example/cb",
      "https://a&b.example/cb",
      "https://a$(b).example/cb",
      "https://client.example/cb?code=mine",
      "https://client.example/cb?x=1&%73tate=mine",
      "",
      7,
    ])
      expect((await register({ redirect_uris: [uri] })).status, String(uri)).toBe(400);
    expect((await register({ redirect_uris: [] })).status).toBe(400);
    expect((await register({ redirect_uris: Array(6).fill(REDIRECT) })).status).toBe(400);
    expect((await register({ token_endpoint_auth_method: "client_secret_basic" })).status).toBe(400);
    expect((await register({ client_name: "x".repeat(9000) })).status).toBe(413);
    expect(await tables()).toBe(before);
  });
});

describe("the consent page", () => {
  test("says who asks, where access goes and for whom; runs no script; cannot be framed", async () => {
    const id = await newClient({ client_name: '<img src=x onerror=alert(1)>\u202e Admin "Tool" (verified) https://good.example' });
    const res = await openConsent(alice, authorizeParams(id, (await pkce()).challenge, { state: '"><script>alert(1)</script>' }));
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).toContain("client.example");
    expect(text).toContain("not checked");
    expect(text).toContain(alice.email);
    expect(text).not.toContain("<script");
    expect(text).not.toContain("<img");
    expect(text).not.toContain("(verified");
    expect(text).not.toContain("\u202e");
    expect(text).toContain('value="read" checked');
    const csp = res.headers.get("content-security-policy")!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("form-action 'self';");
    expect(text).toMatch(/<bdi>[^<]*Admin[^<]*<\/bdi>/);
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("offers only the person's own active workspaces, and never chooses one of several", async () => {
    await as(alice, "/api/workspaces", { method: "POST", body: { name: "Second" } });
    const text = await (await openConsent(alice, authorizeParams(await newClient(), (await pkce()).challenge))).text();
    expect(text).toContain(wsA);
    expect(text).not.toContain(wsB);
    expect(text).not.toMatch(/name="workspace"[^>]*checked/);
  });

  test("a bad request is a page here, never a redirect (no open redirect), whoever asks", async () => {
    const id = await newClient();
    const { challenge } = await pkce();
    const cases: Array<Record<string, string | undefined>> = [
      { redirect_uri: "https://evil.example/cb" },
      { redirect_uri: `${REDIRECT}/more` },
      { redirect_uri: undefined },
      { client_id: undefined },
      { client_id: `${id}x` },
      {
        client_id: `${btoa(JSON.stringify({ v: 1, name: "x", redirect_uris: ["https://evil.example/cb"] })).replace(/=+$/, "")}.${id.split(".")[1]}`,
        redirect_uri: "https://evil.example/cb",
      },
      { response_type: "token" },
      { code_challenge: undefined },
      { code_challenge_method: undefined },
      { code_challenge_method: "plain" },
      { resource: undefined },
      { resource: "https://other.example/mcp" },
      { resource: `${ORIGIN}/api` },
      { state: "s".repeat(1025) },
    ];
    for (const who of [alice, null])
      for (const over of cases) {
        const res = await openConsent(who, authorizeParams(id, challenge, over));
        expect(res.status, JSON.stringify(over)).toBe(400);
        expect(res.headers.get("location")).toBeNull();
      }
    const twice = authorizeParams(id, challenge);
    twice.append("redirect_uri", "https://evil.example/cb");
    expect((await openConsent(alice, twice)).status).toBe(400);
  });

  test("the answer counts only from the app's own page, for the same session and the same request", async () => {
    const id = await newClient();
    const { challenge } = await pkce();
    const form = hiddenFields(await (await openConsent(alice, authorizeParams(id, challenge))).text());
    const allow = { ...form, workspace: wsA, access: "write", decision: "allow" };
    for (const origin of ["https://evil.example", "null", ""]) expect((await answer(alice, allow, { origin })).status, origin).toBe(403);
    expect((await answer(bob, { ...allow, workspace: wsB })).status).toBe(403);
    expect((await answer(await signIn(alice.email), allow)).status).toBe(403);
    expect((await answer(alice, { ...allow, seal: "A".repeat(43) })).status).toBe(403);
    expect((await answer(alice, { ...allow, state: "other" })).status).toBe(403);
    expect((await answer(alice, { ...allow, code_challenge: (await pkce()).challenge })).status).toBe(403);
    expect((await answer(alice, { ...allow, client_id: await newClient({ client_name: "Other" }) })).status).toBe(403);
    expect((await postForm("/api/mcp-oauth/authorize", allow, { origin: ORIGIN })).status).toBe(403);
    // Another person's workspace, no workspace, no decision, and write access the client never asked for.
    expect((await answer(alice, { ...allow, workspace: wsB })).status).toBe(403);
    expect((await answer(alice, { ...allow, workspace: "" })).status).toBe(400);
    const readForm = hiddenFields(await (await openConsent(alice, authorizeParams(id, challenge, { scope: "read" }))).text());
    expect((await answer(alice, { ...readForm, workspace: wsA, access: "write", decision: "allow" })).status).toBe(400);
    const denied = await answer(alice, { ...allow, decision: "deny" });
    expect([denied.status, denied.headers.get("location")]).toEqual([200, null]);
    expect(await count()).toBe(0);
    const made = await answer(alice, allow);
    const target = (await leavesTo(made))!;
    expect([made.status, target.origin + target.pathname, target.searchParams.get("state"), target.searchParams.get("iss")]).toEqual([
      200,
      REDIRECT,
      "st-1",
      ORIGIN,
    ]);
  });

  test("needs a proven email and a sign-in, with its second factor, from the last 10 minutes", async () => {
    const id = await newClient();
    const { challenge } = await pkce();
    const allow = {
      ...hiddenFields(await (await openConsent(alice, authorizeParams(id, challenge))).text()),
      workspace: wsA,
      access: "read",
      decision: "allow",
    };
    const refusedNow = async (why: string) => {
      const page = await openConsent(alice, authorizeParams(id, challenge));
      expect(page.status, why).toBe(403);
      expect(await page.text(), why).toContain("/api/mcp-oauth/authorize?");
      expect((await answer(alice, allow)).status, why).toBe(403);
    };
    expect((await openConsent(null, authorizeParams(id, challenge))).status).toBe(403);
    await run('UPDATE "user" SET "emailVerified" = 0 WHERE "id" = ?', alice.id);
    await refusedNow("email not proven");
    await run('UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?', alice.id);
    const fresh = (await db.prepare('SELECT "createdAt" AS at FROM "session" WHERE "id" = ?').bind(alice.sessionId).first<{ at: string }>())!.at;
    await run('UPDATE "session" SET "createdAt" = ? WHERE "id" = ?', new Date(Date.now() - 11 * 60_000).toISOString(), alice.sessionId);
    await refusedNow("an old session");
    await run('UPDATE "session" SET "createdAt" = ? WHERE "id" = ?', fresh, alice.sessionId);
    await run('INSERT INTO "two_factor" ("userId", "secret", "enabledAt", "createdAt") VALUES (?, \'x\', ?, ?)', alice.id, fresh, fresh);
    await run('UPDATE "session" SET "secondFactorAt" = ? WHERE "id" = ?', new Date(Date.now() - 11 * 60_000).toISOString(), alice.sessionId);
    await refusedNow("an old second factor");
    expect(await count()).toBe(0);
  });

  test("is not made when it cannot be recorded, and a person has at most 50", async () => {
    const id = await newClient();
    const { challenge } = await pkce();
    await run(
      `INSERT INTO mcpo_grants (id, workspace_id, user_id, session_id, client_hash, client_name, redirect_uri, scope, role_cap, resource, security_stamp, code_challenge, code_expires_at, expires_at, created_at)
       WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 49)
       SELECT 'mcpg_' || printf('%032d', i), ?, ?, 's', printf('%064d', i), 'x', ?, 'read', 'member', ?, printf('%064d', i), ?, ?, ?, 1 FROM n`,
      wsA,
      alice.id,
      REDIRECT,
      RESOURCE,
      challenge,
      Date.now() + 1e7,
      Date.now() + 1e7,
    );
    const both = await Promise.all([consent(alice, wsA, id, challenge), consent(alice, wsA, id, challenge)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await count("user_id = ?", alice.id)).toBe(50);
    await run("DELETE FROM mcpo_grants");
    await run("DROP TABLE audit_events");
    expect((await consent(alice, wsA, id, challenge)).status).toBe(503);
    expect(await count()).toBe(0);
  });
});

describe("codes and tokens", () => {
  test("a code works once, for its client, address, verifier and resource; a second use ends the connection", async () => {
    const id = await newClient();
    const { verifier, challenge } = await pkce();
    const fresh = async () => codeFrom(await consent(alice, wsA, id, challenge));
    // Malformed or aimed elsewhere: refused, and the code is still good.
    let code = await fresh();
    expect((await redeem(code, id, verifier, { resource: "https://other.example/mcp" })).json.error).toBe("invalid_target");
    expect((await redeem(code, id, "short")).status).toBe(400);
    expect((await redeem(`${code.slice(0, -2)}AA`, id, verifier)).status).toBe(400);
    const got = await redeem(code, id, verifier);
    expect([got.status, got.json.token_type, got.json.scope]).toEqual([200, "Bearer", "read write"]);
    expect(await works(got.json.access_token)).toBe(200);
    // Whoever only found the spent code cannot end the connection with it; the client that used it twice does.
    const finder = await newClient({ client_name: "Finder" });
    for (const [client, proof] of [
      [finder, verifier],
      [id, "v".repeat(43)],
      [id, challenge],
    ] as const)
      expect((await redeem(code, client, proof)).json.error).toBe("invalid_grant");
    expect(await works(got.json.access_token)).toBe(200);
    expect((await redeem(code, id, verifier)).json.error).toBe("invalid_grant");
    expect(await works(got.json.access_token)).toBe(401);
    expect(await recordedEndings()).toEqual([[/mcpg_[0-9a-f]{32}/.exec(code)![0], "code_used_again"]]);
    expect((await refresh(got.json.refresh_token, id)).status).toBe(400);
    // A genuine code with a wrong verifier, client or address is burnt.
    const other = await newClient({ client_name: "Other" });
    for (const attempt of [
      (c: string) => redeem(c, id, "v".repeat(43)),
      (c: string) => redeem(c, id, challenge),
      (c: string) => redeem(c, other, verifier),
      (c: string) => redeem(c, id, verifier, { redirect_uri: "https://client.example/other" }),
    ]) {
      code = await fresh();
      expect((await attempt(code)).json.error).toBe("invalid_grant");
      expect((await redeem(code, id, verifier)).status).toBe(400);
    }
    code = await fresh();
    await run("UPDATE mcpo_grants SET code_expires_at = ?", Date.now() - 1);
    expect((await redeem(code, id, verifier)).status).toBe(400);
    expect(await count()).toBe(0);
  });

  test("of racing redemptions and refreshes at most one gets tokens", async () => {
    const id = await newClient();
    const { verifier, challenge } = await pkce();
    const code = await codeFrom(await consent(alice, wsA, id, challenge));
    const won = (await Promise.all(Array.from({ length: 6 }, () => redeem(code, id, verifier)))).filter((r) => r.status === 200);
    expect(won.length).toBeLessThanOrEqual(1);
    const c = await connect(alice, wsA);
    const again = (await Promise.all(Array.from({ length: 6 }, () => refresh(c.refresh, c.clientId)))).filter((r) => r.status === 200);
    expect(again.length).toBeLessThanOrEqual(1);
    for (const r of [...won, ...again]) expect(await works(r.json.access_token)).toBe(401);
  });

  test("a refresh rotates both tokens; the old one used again ends everything; the scope never widens", async () => {
    const c = await connect(alice, wsA, "read");
    expect((await refresh(c.refresh, c.clientId, { scope: "read write" })).json.error).toBe("invalid_scope");
    expect((await refresh(c.refresh, await newClient({ client_name: "Other" }))).status).toBe(400);
    expect((await refresh(c.refresh, c.clientId, { resource: "https://other.example/mcp" })).json.error).toBe("invalid_target");
    const next = await refresh(c.refresh, c.clientId);
    expect([next.status, next.json.scope]).toEqual([200, "read"]);
    expect(await works(c.access)).toBe(401);
    expect(await works(next.json.access_token)).toBe(200);
    expect((await refresh(c.refresh, c.clientId)).status).toBe(400);
    expect(await recordedEndings()).toEqual([[c.id, "refresh_token_used_again"]]);
    expect(await works(next.json.access_token)).toBe(401);
    expect(await count()).toBe(0);
  });

  test("a made-up code, token or client changes nothing; nothing secret is stored", async () => {
    const c = await connect(alice, wsA);
    for (const forged of [
      `mcprt_${c.id}.${"A".repeat(43)}.${"A".repeat(43)}`,
      `mcpac_${c.id}.${"A".repeat(43)}.${"A".repeat(43)}`,
      c.refresh.replace("mcprt_", "mcpac_"),
    ]) {
      expect((await refresh(forged, c.clientId)).status).toBe(400);
      expect((await redeem(forged, c.clientId, "v".repeat(43))).status).toBe(400);
    }
    expect((await postForm("/api/mcp-oauth/revoke", { token: c.refresh, client_id: await newClient({ client_name: "Other" }) })).status).toBe(200);
    expect(await works(c.access)).toBe(200);
    expect(await works(`mcpat_${"A".repeat(43)}`)).toBe(401);
    const stored = JSON.stringify((await db.prepare("SELECT * FROM mcpo_grants").all()).results);
    for (const secret of [c.access, c.refresh, c.clientId]) expect(stored).not.toContain(secret);
    expect((await postForm("/api/mcp-oauth/revoke", { token: c.refresh, client_id: c.clientId })).status).toBe(200);
    expect(await works(c.access)).toBe(401);
    expect(await recordedEndings()).toEqual([[c.id, "ended_by_client"]]);
    // By its access token too, but not by one that has been replaced.
    const d = await connect(alice, wsA);
    const next = await refresh(d.refresh, d.clientId);
    expect((await postForm("/api/mcp-oauth/revoke", { token: d.access, client_id: d.clientId })).status).toBe(200);
    expect(await works(next.json.access_token)).toBe(200);
    expect((await postForm("/api/mcp-oauth/revoke", { token: next.json.access_token, client_id: d.clientId })).status).toBe(200);
    expect(await works(next.json.access_token)).toBe(401);
  });

  test("tokens expire, and the connection as a whole does too", async () => {
    const c = await connect(alice, wsA);
    await run("UPDATE mcpo_grants SET access_expires_at = ?", Date.now() - 1);
    expect(await works(c.access)).toBe(401);
    expect((await refresh(c.refresh, c.clientId)).status).toBe(200);
    const d = await connect(alice, wsA);
    await run("UPDATE mcpo_grants SET expires_at = ? WHERE id = ?", Date.now() - 1, d.id);
    expect(await works(d.access)).toBe(401);
    expect((await refresh(d.refresh, d.clientId)).status).toBe(400);
  });
});

describe("what a token opens", () => {
  test("only /mcp of this app, only its workspace, never as an owner, and never what is for people only", async () => {
    const c = await connect(alice, wsA);
    for (const [method, path] of [
      ["GET", "/api/records/notes"],
      ["GET", "/api/notes"],
      ["GET", "/api/notifications"],
      ["GET", "/api/api-keys"],
      ["GET", "/api/auth/sessions"],
      ["GET", "/api/mcp-oauth/connections"],
      ["GET", "/api/workspaces"],
    ] as const)
      expect((await send(path, { method, headers: { authorization: `Bearer ${c.access}`, "x-workspace-id": wsA } })).status, path).toBe(401);
    // The same app under another address is another resource.
    expect((await mcp(c.access, "tools/list", {}, "https://other.test")).status).toBe(401);
    const names = ((await mcp(c.access, "tools/list")).json.result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(names.filter((n) => /oauth|connection|consent|api_key|workspace|auth/.test(n))).toEqual([]);
    // Another workspace cannot be named: the tool has no such argument.
    expect((await callTool(c.access, "create_notes", { body: { body: "into-b" }, workspaceId: wsB })).json.result.isError).toBe(true);
    const made = await callTool(c.access, "create_notes", { body: { body: "from-a" } });
    expect(made.status, JSON.stringify(made.json)).toBe(200);
    const list = await callTool(c.access, "list_notes");
    expect(JSON.stringify(list.json)).toContain("from-a");
    const b = await connect(bob, wsB);
    expect(JSON.stringify((await callTool(b.access, "list_notes")).json)).not.toContain("from-a");
    const audit = JSON.stringify((await db.prepare("SELECT * FROM audit_events").all()).results);
    expect(audit).toContain("mcp.app_connected");
    expect(audit).toContain(alice.id);
    expect(audit).not.toContain(c.access);
  });

  test("a read connection cannot write: 403 insufficient_scope, and nothing is stored", async () => {
    const c = await connect(alice, wsA, "read");
    const names = ((await mcp(c.access, "tools/list")).json.result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(names).toContain("list_notes");
    expect(names).not.toContain("create_notes");
    const refused = await callTool(c.access, "create_notes", { body: { body: "no" } });
    expect(refused.status).toBe(403);
    expect(refused.headers.get("www-authenticate")).toContain('error="insufficient_scope"');
    expect(JSON.stringify((await callTool(c.access, "list_notes")).json)).not.toContain('"no"');
  });

  test("the role is the lowest of now, then and admin; a member stays without a member's missing permission", async () => {
    const carol = await signUp("carol");
    await join(wsA, alice, carol, "admin");
    const c = await connect(carol, wsA);
    const note = () => callTool(c.access, "send_notification", { body: { userId: carol.id, title: "t", body: "b" } });
    const text = async () => JSON.stringify((await note()).json);
    expect(await text()).not.toContain("FORBIDDEN_PERMISSION");
    await run("UPDATE mw_members SET role = 'member' WHERE user_id = ?", carol.id);
    expect(await text()).toContain("FORBIDDEN_PERMISSION");
    const asMember = await connect(carol, wsA);
    await run("UPDATE mw_members SET role = 'owner' WHERE user_id = ?", carol.id);
    expect(JSON.stringify((await callTool(asMember.access, "send_notification", { body: { userId: carol.id, title: "t", body: "b" } })).json)).toContain(
      "FORBIDDEN_PERMISSION",
    );
  });
});

describe("the end of access", () => {
  const dead = async (c: { access: string; refresh: string; clientId: string }) => {
    expect(await works(c.access)).toBe(401);
    expect((await refresh(c.refresh, c.clientId)).status).toBe(400);
  };

  test("leaving the workspace ends it, and joining again does not bring it back", async () => {
    const carol = await signUp("carol");
    await join(wsA, alice, carol);
    const used = await connect(carol, wsA);
    const unused = await connect(carol, wsA);
    await run("DELETE FROM mw_members WHERE user_id = ?", carol.id);
    await dead(used);
    await run("INSERT INTO mw_members (workspace_id, user_id, role, joined_at) VALUES (?, ?, 'member', '2030-01-01 00:00:00')", wsA, carol.id);
    await dead(unused);
  });

  test("a suspended workspace refuses every call and refresh, and only for as long", async () => {
    const c = await connect(alice, wsA);
    await run("UPDATE mw_workspaces SET suspended = 1 WHERE id = ?", wsA);
    expect(await works(c.access)).toBe(403);
    const paused = await refresh(c.refresh, c.clientId);
    expect([paused.status, paused.json.error, paused.json.error_description]).toEqual([400, "invalid_request", "Workspace suspended"]);
    expect((await openConsent(alice, authorizeParams(await newClient(), (await pkce()).challenge))).status).toBe(403);
    await run("UPDATE mw_workspaces SET suspended = 0 WHERE id = ?", wsA);
    expect(await works(c.access)).toBe(200);
  });

  test("a two-factor rule is judged with the person's real role, and pauses the connection", async () => {
    const c = await connect(alice, wsA);
    await run("UPDATE mcpo_grants SET role_cap = 'member'");
    await run("UPDATE mw_workspaces SET two_factor_rule = 'admins' WHERE id = ?", wsA);
    expect(await works(c.access)).toBe(403);
    expect((await refresh(c.refresh, c.clientId)).json.error).toBe("invalid_request");
    await run("UPDATE mw_workspaces SET two_factor_rule = 'off' WHERE id = ?", wsA);
    expect(await works(c.access)).toBe(200);
  });

  test.each([
    ["a changed password", `UPDATE "account" SET "password" = 'other' WHERE "userId" = ?`],
    ["a changed email", `UPDATE "user" SET "email" = 'new@example.test' WHERE "id" = ?`],
    ["an email no longer proven", `UPDATE "user" SET "emailVerified" = 0 WHERE "id" = ?`],
    ["two-factor turned on", `INSERT INTO "two_factor" ("userId", "secret", "enabledAt", "createdAt") VALUES (?, 'x', '2026-12-30', '2026-12-30')`],
    ["a deleted account", `DELETE FROM "user" WHERE "id" = ?`],
  ])("%s ends it", async (_name, sql) => {
    const c = await connect(alice, wsA);
    const idle = await connect(alice, wsA);
    await run(sql, alice.id);
    await dead(c);
    expect((await refresh(idle.refresh, idle.clientId)).status).toBe(400);
    expect(await count("user_id = ?", alice.id)).toBe(0);
    if (_name !== "a deleted account")
      expect(await recordedEndings()).toEqual([
        [c.id, "no_longer_allowed"],
        [idle.id, "no_longer_allowed"],
      ]);
  });

  test("ending sessions ends what was connected in them, on core-auth's routes and Better Auth's own", async () => {
    const paths: Array<(me: Person, other: Person) => Promise<Response>> = [
      (me) => as(me, "/api/auth/sessions/revoke-others", { method: "POST" }),
      (me, other) => as(me, `/api/auth/sessions/${other.sessionId}`, { method: "DELETE" }),
      (me) => as(me, "/api/auth/revoke-other-sessions", { method: "POST", body: {} }),
      async (me, other) => {
        const token = decodeURIComponent(/session_token=([^;]+)/.exec(other.cookie)![1]!).split(".")[0]!;
        return as(me, "/api/auth/revoke-session", { method: "POST", body: { token } });
      },
    ];
    for (const [i, revoke] of paths.entries()) {
      const thief = await signIn(alice.email);
      const stolen = await connect(thief, wsA);
      const own = await connect(alice, wsA);
      const bobs = await connect(bob, wsB);
      expect((await revoke(alice, thief)).status, String(i)).toBe(200);
      expect((await as(thief, "/api/auth/sessions")).status, String(i)).toBe(401);
      await dead(stolen);
      expect([await works(own.access), await works(bobs.access)], String(i)).toEqual([200, 200]);
    }
    const all = await connect(alice, wsA);
    expect((await as(alice, "/api/auth/revoke-sessions", { method: "POST", body: {} })).status).toBe(200);
    await dead(all);
  });

  test("an ordinary sign-out keeps it", async () => {
    const c = await connect(alice, wsA);
    expect((await as(alice, "/api/auth/logout", { method: "POST" })).status).toBe(200);
    expect(await works(c.access)).toBe(200);
  });

  test("a person sees and ends only their own connections, by API and by page", async () => {
    const c = await connect(alice, wsA);
    const d = await connect(alice, wsA, "read");
    const list = (await (await as(alice, "/api/mcp-oauth/connections")).json()) as { connections: Array<Record<string, unknown>> };
    expect(list.connections.map((x) => [x.name, x.scope, x.sentTo]).sort()).toEqual(
      [
        ["Test Client", "read write", "client.example"],
        ["Test Client", "read", "client.example"],
      ].sort(),
    );
    expect(await (await as(bob, "/api/mcp-oauth/connections")).json()).toEqual({ connections: [] });
    expect((await send("/api/mcp-oauth/connections")).status).toBe(401);
    expect((await send(`/api/mcp-oauth/connections/${c.id}`, { method: "DELETE" })).status).toBe(401);
    expect((await as(bob, `/api/mcp-oauth/connections/${c.id}`, { method: "DELETE" })).status).toBe(404);
    expect(
      (await send(`/api/mcp-oauth/connections/${c.id}`, { method: "DELETE", headers: { cookie: alice.cookie, origin: "https://evil.example" } })).status,
    ).toBe(403);
    expect(await works(c.access)).toBe(200);
    expect((await as(alice, `/api/mcp-oauth/connections/${c.id}`, { method: "DELETE" })).status).toBe(200);
    await dead(c);
    const page = await (await as(alice, "/api/mcp-oauth/connected")).text();
    expect(page).toContain("End this connection");
    const form = { ...hiddenFields(page), id: d.id };
    expect((await postForm("/api/mcp-oauth/connected", form, { cookie: alice.cookie, origin: "https://evil.example" })).status).toBe(403);
    expect((await postForm("/api/mcp-oauth/connected", form, { cookie: bob.cookie, origin: ORIGIN })).status).toBe(403);
    expect(await works(d.access)).toBe(200);
    expect((await postForm("/api/mcp-oauth/connected", form, { cookie: alice.cookie, origin: ORIGIN })).status).toBe(303);
    await dead(d);
  });

  test("without its secret nothing works, and a new secret ends every connection", async () => {
    const c = await connect(alice, wsA);
    const { MCP_OAUTH_SECRET: _gone, ...bare } = testEnv;
    const list = (vars: unknown) =>
      send(
        "/mcp",
        {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${c.access}` },
          body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
        },
        vars,
      );
    expect((await list(bare)).status).toBe(503);
    expect((await send("/api/mcp-oauth/register", { method: "POST", body: "{}" }, bare)).status).toBe(503);
    expect((await list({ ...bare, MCP_OAUTH_SECRET: "another-test-only-secret-0123456789abcdef" })).status).toBe(401);
  });
});
