// Story 14.10: who can shut whom out, and the single checks each of which another one usually hides. On the assembled app
// (out/mcp-oauth), as in mcp-oauth.attack.test.ts.
import { beforeEach, describe, expect, test } from "vitest";
import {
  ORIGIN,
  answer,
  as,
  authorizeParams,
  codeFrom,
  connect,
  consent,
  count,
  db,
  freshApp,
  hiddenFields,
  leavesTo,
  mcp,
  newClient,
  openConsent,
  pkce,
  postForm,
  recordedEndings,
  redeem,
  refresh,
  run,
  send,
  testEnv,
  workspaceOf,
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

/** The environment with lower numbers for some buckets, through the variable an operator would use. */
const withLimits = (limits: Record<string, number>) => ({
  ...testEnv,
  PX_RATE_LIMITS: JSON.stringify({
    ...(JSON.parse(String((testEnv as Record<string, unknown>).PX_RATE_LIMITS)) as object),
    ...Object.fromEntries(Object.entries(limits).map(([bucket, limit]) => [bucket, { limit }])),
  }),
});
const HOSTED = { "cf-connecting-ip": "203.0.113.7" };
const post = (path: string, form: Record<string, string>, vars: unknown, headers: Record<string, string> = HOSTED) =>
  send(
    path,
    { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(form).toString() },
    vars,
  );
const registerFrom = (vars: unknown, headers: Record<string, string> = HOSTED) =>
  send(
    "/api/mcp-oauth/register",
    {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ redirect_uris: ["https://client.example/callback"] }),
    },
    vars,
  );
const listTools = async (bearer: string, vars: unknown, headers: Record<string, string> = HOSTED) =>
  (
    await send(
      "/mcp",
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${bearer}`, ...headers },
        body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
      },
      vars,
    )
  ).status;

describe("limits: bounded, and nobody can use up another person's", () => {
  test("registration takes a hosted client's many users from one address, and has an end", async () => {
    for (let i = 0; i < 60; i += 1) expect((await registerFrom(testEnv)).status).toBe(201);
    const low = withLimits({ "mcp-oauth-register-ip": 61 });
    expect((await registerFrom(low)).status).toBe(201);
    expect((await registerFrom(low)).status).toBe(429);
    expect((await registerFrom(low, { "cf-connecting-ip": "198.51.100.9" })).status).toBe(201);
  });

  test("/token and /revoke: a flood of made-up values from the same address does not stop anyone's genuine ones", async () => {
    const a = await connect(alice, wsA);
    const b = await connect(bob, wsB);
    const vars = withLimits({ "mcp-oauth-unknown-ip": 3, "mcp-oauth-exchange-connection": 2, "mcp-oauth-revoke-token": 2 });
    const token = (form: Record<string, string>) => post("/api/mcp-oauth/token", form, vars);
    const forged = `${a.refresh.slice(0, -4)}AAAA`;
    const madeUp: Array<[number, Record<string, string>]> = [
      [400, { grant_type: "refresh_token", client_id: a.clientId, refresh_token: forged }],
      [401, { grant_type: "refresh_token", client_id: "nobody", refresh_token: a.refresh }],
      [400, { grant_type: "password", client_id: a.clientId }],
    ];
    for (const [status, form] of madeUp) expect((await token(form)).status).toBe(status);
    const over = await token(madeUp[0]![1]);
    expect(over.status).toBe(429);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await post("/api/mcp-oauth/revoke", { client_id: a.clientId, token: "nothing" }, vars)).status).toBe(429);
    // From the very same address the genuine ones go on, each connection by itself.
    const next = await token({ grant_type: "refresh_token", client_id: a.clientId, refresh_token: a.refresh });
    expect(next.status).toBe(200);
    const second = ((await next.json()) as { refresh_token: string }).refresh_token;
    const last = await token({ grant_type: "refresh_token", client_id: a.clientId, refresh_token: second });
    expect(last.status).toBe(200);
    const third = ((await last.json()) as { refresh_token: string }).refresh_token;
    expect((await token({ grant_type: "refresh_token", client_id: a.clientId, refresh_token: third })).status).toBe(429);
    expect((await token({ grant_type: "refresh_token", client_id: b.clientId, refresh_token: b.refresh })).status).toBe(200);
    expect((await post("/api/mcp-oauth/revoke", { client_id: b.clientId, token: b.refresh }, vars)).status).toBe(200);
    expect(await count("id = ?", b.id)).toBe(0);
  });

  test("a thief with another client cannot keep the real one from refreshing or from ending the connection", async () => {
    const a = await connect(alice, wsA);
    const thief = await newClient({ client_name: "Thief" });
    const vars = withLimits({ "mcp-oauth-exchange-connection": 1, "mcp-oauth-revoke-token": 1 });
    const refreshAs = (id: string, value: string) => post("/api/mcp-oauth/token", { grant_type: "refresh_token", client_id: id, refresh_token: value }, vars);
    for (const status of [400, 429]) expect((await refreshAs(thief, a.refresh)).status).toBe(status);
    const next = await refreshAs(a.clientId, a.refresh);
    expect(next.status).toBe(200);
    const { refresh_token: token } = (await next.json()) as { refresh_token: string };
    for (const status of [200, 429]) expect((await post("/api/mcp-oauth/revoke", { client_id: thief, token }, vars)).status).toBe(status);
    expect(await count("id = ?", a.id)).toBe(1);
    expect((await post("/api/mcp-oauth/revoke", { client_id: a.clientId, token }, vars)).status).toBe(200);
    expect(await count("id = ?", a.id)).toBe(0);
  });

  test("a spent code cannot use up the refreshes of its connection", async () => {
    const id = await newClient();
    const { verifier, challenge } = await pkce();
    const code = await codeFrom(await consent(alice, wsA, id, challenge));
    const got = await redeem(code, id, verifier);
    const vars = withLimits({ "mcp-oauth-exchange-connection": 2 });
    const again = { grant_type: "authorization_code", client_id: id, code, code_verifier: "v".repeat(43) };
    for (const status of [400, 429, 429]) expect((await post("/api/mcp-oauth/token", again, vars)).status).toBe(status);
    expect((await post("/api/mcp-oauth/token", { grant_type: "refresh_token", client_id: id, refresh_token: got.json.refresh_token }, vars)).status).toBe(200);
  });

  test("/mcp: made-up tokens are limited by address, without touching the genuine ones from there", async () => {
    const a = await connect(alice, wsA);
    const vars = withLimits({ "mcp-oauth-access-ip": 2 });
    for (const status of [401, 401, 429]) expect(await listTools(`${a.access.slice(0, -4)}AAAA`, vars)).toBe(status);
    expect(await listTools(`mcpat_${"A".repeat(43)}`, vars, { "cf-connecting-ip": "198.51.100.9" })).toBe(401);
    for (let i = 0; i < 4; i += 1) expect(await listTools(a.access, vars)).toBe(200);
  });

  test("/mcp: a dead token is limited by itself, not its connection's next one", async () => {
    const a = await connect(alice, wsA);
    const next = await refresh(a.refresh, a.clientId);
    const vars = withLimits({ "mcp-oauth-access-token": 2 });
    for (const status of [401, 401, 429]) expect(await listTools(a.access, vars)).toBe(status);
    expect(await listTools(next.json.access_token, vars)).toBe(200);
  });

  test("/mcp: a person's connections to one workspace share one limit, which is nobody else's", async () => {
    const [one, two, other] = [await connect(alice, wsA), await connect(alice, wsA), await connect(bob, wsB)];
    const elsewhere = await connect(alice, await workspaceOf(alice, "Second"));
    const vars = withLimits({ "mcp-key": 2 });
    expect([await listTools(one.access, vars), await listTools(two.access, vars)]).toEqual([200, 200]);
    expect([await listTools(one.access, vars), await listTools(two.access, vars)]).toEqual([429, 429]);
    expect([await listTools(other.access, vars), await listTools(elsewhere.access, vars)]).toEqual([200, 200]);
  });

  test("the consent page counts by person: a colleague at the same address is not shut out", async () => {
    const id = await newClient();
    const { challenge } = await pkce();
    const vars = withLimits({ "mcp-oauth-authorize-user": 2, "mcp-oauth-consent-user": 2 });
    const open = (who: Person) => send(`/api/mcp-oauth/authorize?${authorizeParams(id, challenge)}`, { headers: { cookie: who.cookie, ...HOSTED } }, vars);
    const form = hiddenFields(await (await open(alice)).text());
    expect([(await open(alice)).status, (await open(alice)).status, (await open(bob)).status]).toEqual([200, 429, 200]);
    const deny = async (who: Person, fields: Record<string, string>) =>
      (await post("/api/mcp-oauth/authorize", { ...fields, decision: "deny" }, vars, { cookie: who.cookie, origin: ORIGIN, ...HOSTED })).status;
    expect([await deny(alice, form), await deny(alice, form), await deny(alice, form)]).toEqual([200, 200, 429]);
    expect(await deny(bob, hiddenFields(await (await open(bob)).text()))).toBe(200);
  });

  test("when nothing can be counted, nothing is let through", async () => {
    const a = await connect(alice, wsA);
    await run("DROP TABLE px_rate_limits");
    expect((await registerFrom(testEnv)).status).toBe(503);
    expect((await refresh(a.refresh, a.clientId)).status).toBe(503);
    expect((await postForm("/api/mcp-oauth/token", { grant_type: "x" })).status).toBe(503);
    expect((await postForm("/api/mcp-oauth/revoke", { token: a.refresh, client_id: a.clientId })).status).toBe(503);
    expect(await works(a.access)).toBe(503);
    expect(await works("mcpat_x")).toBe(503);
    expect(await count("id = ?", a.id)).toBe(1);
  });
});

describe("single checks", () => {
  test("an origin the app allows for its API can neither read the consent page nor answer it", async () => {
    const friend = "https://front.example";
    const vars = { ...testEnv, PX_ALLOWED_ORIGINS: friend };
    const headers = { cookie: alice.cookie, origin: friend };
    const id = await newClient();
    const { challenge } = await pkce();
    const path = `/api/mcp-oauth/authorize?${authorizeParams(id, challenge)}`;
    // The control: this origin may read the app's API.
    const api = await send("/api/mcp-oauth/connections", { headers }, vars);
    expect([api.status, api.headers.get("access-control-allow-origin")]).toEqual([200, friend]);
    for (const page of [await send(path, { headers }, vars), await send("/api/mcp-oauth/connected", { headers }, vars)]) {
      expect(page.status).toBe(200);
      expect([...page.headers.keys()].filter((name) => name.startsWith("access-control-"))).toEqual([]);
    }
    const form = {
      ...hiddenFields(await (await openConsent(alice, authorizeParams(id, challenge))).text()),
      workspace: wsA,
      access: "read",
      decision: "allow",
    };
    const refused = await post("/api/mcp-oauth/authorize", form, vars, headers);
    expect(refused.status).toBe(403);
    expect(await leavesTo(refused)).toBeNull();
    const c = await connect(alice, wsA);
    const seal = hiddenFields(await (await as(alice, "/api/mcp-oauth/connected")).text());
    expect((await post("/api/mcp-oauth/connected", { ...seal, id: c.id }, vars, headers)).status).toBe(403);
    expect(await count()).toBe(1);
    expect((await answer(alice, form)).status).toBe(200);
  });

  test("a code and a refresh token work only at the address of the app they were made for", async () => {
    const id = await newClient();
    const { verifier, challenge } = await pkce();
    const code = await codeFrom(await consent(alice, wsA, id, challenge));
    const other = "https://other.test/api/mcp-oauth/token";
    const redemption = { grant_type: "authorization_code", client_id: id, code, code_verifier: verifier };
    expect((await postForm(other, redemption)).status).toBe(400);
    const got = await redeem(code, id, verifier);
    expect(got.status).toBe(200);
    expect((await postForm(other, { grant_type: "refresh_token", client_id: id, refresh_token: got.json.refresh_token })).status).toBe(400);
    expect((await refresh(got.json.refresh_token, id)).status).toBe(200);
  });

  test("a refresh token that was not used for 30 days is over", async () => {
    const c = await connect(alice, wsA);
    const left = Number((await db.prepare("SELECT refresh_expires_at AS at FROM mcpo_grants").first<{ at: number }>())!.at);
    expect(Math.round((left - Date.now()) / 86_400_000)).toBe(30);
    await run("UPDATE mcpo_grants SET refresh_expires_at = ?", Date.now() - 1);
    expect((await refresh(c.refresh, c.clientId)).json.error).toBe("invalid_grant");
    expect(await recordedEndings()).toEqual([[c.id, "expired"]]);
    expect(await count()).toBe(0);
  });

  test("the answer keeps the client's own address exactly as it registered it", async () => {
    const uri = "https://client.example/cb?team=a%20b&x=1;2";
    const id = await newClient({ redirect_uris: [uri] });
    const page = await openConsent(alice, authorizeParams(id, (await pkce()).challenge, { redirect_uri: uri, state: 'a&b="c' }));
    const back = (await leavesTo(await answer(alice, { ...hiddenFields(await page.text()), workspace: wsA, access: "read", decision: "allow" })))!;
    expect(back.href.startsWith(`${uri}&code=mcpac_`)).toBe(true);
    expect([back.searchParams.get("state"), back.searchParams.get("iss")]).toEqual(['a&b="c', ORIGIN]);
  });

  test("a code is only put off while the workspace is suspended", async () => {
    const id = await newClient();
    const { verifier, challenge } = await pkce();
    const code = await codeFrom(await consent(alice, wsA, id, challenge));
    await run("UPDATE mw_workspaces SET suspended = 1 WHERE id = ?", wsA);
    expect((await redeem(code, id, verifier)).json.error).toBe("invalid_request");
    await run("UPDATE mw_workspaces SET suspended = 0 WHERE id = ?", wsA);
    expect((await redeem(code, id, verifier)).status).toBe(200);
  });

  test("while the workspace is suspended nothing new is connected, and a connection can still be seen and ended", async () => {
    const c = await connect(alice, wsA);
    const page = await openConsent(alice, authorizeParams(await newClient(), (await pkce()).challenge));
    const form = { ...hiddenFields(await page.text()), workspace: wsA, access: "read", decision: "allow" };
    await run("UPDATE mw_workspaces SET suspended = 1 WHERE id = ?", wsA);
    const refused = await answer(alice, form);
    expect(await refused.clone().text()).toContain("Workspace suspended");
    expect([refused.status, await leavesTo(refused), await count()]).toEqual([403, null, 1]);
    const seen = (await (await as(alice, "/api/mcp-oauth/connections")).json()) as { connections: Array<{ id: string }> };
    expect(seen.connections.map((g) => g.id)).toEqual([c.id]);
    expect((await as(alice, `/api/mcp-oauth/connections/${c.id}`, { method: "DELETE" })).status).toBe(200);
    expect(await count()).toBe(0);
  });

  test("the metadata is not given over plain http", async () => {
    for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-authorization-server"])
      expect((await send(`http://example.test${path}`)).status).toBe(400);
    expect((await mcp(null, "tools/list")).status).toBe(401);
  });
});
