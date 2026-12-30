import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createStudioApiApp, getStudioControlPlane } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { createStudioTokenResolver } from "../src/security/token-vault.ts";
import { currentAccess } from "../src/security/cloudflare-sign-in.ts";

// Story 16.6: connecting Cloudflare by signing in there, against a stand-in for Cloudflare that is as strict as it may be:
// a code and a refresh token work once, a refresh token used twice ends the sign-in, and a renewal ends the old access token.

const rawEnv = env as unknown as StudioApiEnv;
const ONE = "1".repeat(32);
const TWO = "2".repeat(32);
const short = () => crypto.randomUUID().slice(0, 8);

function cloudflare() {
  const state = {
    accounts: [
      { id: ONE, name: "First account" },
      { id: TWO, name: "Second account" },
    ],
    scope: "account-settings.read workers-scripts.write d1.write queues.write offline_access",
    expiresIn: 3600,
    grants: new Map<string, { access: string; refresh: string; spent: Set<string> }>(),
    revokeFails: false,
    renewals: 0,
    renewalDelayMs: 0,
    revoked: 0,
    tokenForms: [] as URLSearchParams[],
    api: [] as Array<{ method: string; path: string; token: string }>,
    refuse: (_path: string) => false,
    onExchange: async () => {},
  };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const issue = (id: string) => {
    const grant = state.grants.get(id) ?? { access: "", refresh: "", spent: new Set<string>() };
    Object.assign(grant, { access: `ACCESS-${crypto.randomUUID()}`, refresh: `REFRESH-${crypto.randomUUID()}` });
    state.grants.set(id, grant);
    return json({ access_token: grant.access, refresh_token: grant.refresh, expires_in: state.expiresIn, scope: state.scope, token_type: "bearer" });
  };
  const dash = (async (input: string, init: RequestInit) => {
    const form = new URLSearchParams(String(init.body));
    if (form.get("client_secret") !== "client-secret") return json({ error: "invalid_client" }, 401);
    if (String(input).endsWith("/revoke")) {
      if (state.revokeFails) return json({ error: "server_error" }, 500);
      for (const [id, grant] of state.grants) {
        if (grant.refresh === form.get("token")) {
          state.grants.delete(id);
          state.revoked += 1;
        }
      }
      return new Response(null, { status: 200 });
    }
    state.tokenForms.push(form);
    if (form.get("grant_type") === "authorization_code") {
      await state.onExchange();
      const code = form.get("code")!;
      return state.grants.has(code) ? json({ error: "invalid_grant" }, 400) : issue(code);
    }
    if (state.renewalDelayMs) await new Promise((resolve) => setTimeout(resolve, state.renewalDelayMs));
    const refresh = form.get("refresh_token")!;
    for (const [id, grant] of state.grants) {
      if (grant.spent.has(refresh)) state.grants.delete(id);
      else if (grant.refresh === refresh) {
        grant.spent.add(refresh);
        state.renewals += 1;
        return issue(id);
      }
    }
    return json({ error: "invalid_grant" }, 400);
  }) as unknown as typeof fetch;
  const fetchApi = async (request: Request) => {
    const url = new URL(request.url);
    const token = request.headers.get("authorization")!.slice("Bearer ".length);
    state.api.push({ method: request.method, path: url.pathname, token });
    if (![...state.grants.values()].some((g) => g.access === token)) {
      return json({ success: false, errors: [{ code: 10000, message: `Authentication error for ${token}` }], result: null }, 401);
    }
    const path = url.pathname.replace("/client/v4", "");
    if (state.refuse(path)) return json({ success: false, errors: [{ code: 10000, message: `Not allowed: ${token}` }], result: null }, 403);
    if (path === "/accounts") return json({ success: true, errors: [], result: state.accounts, result_info: { total_pages: 1 } });
    const account = state.accounts.find((a) => path === `/accounts/${a.id}`);
    return json({ success: true, errors: [], result: account ?? [] });
  };
  return { state, dash, fetchApi };
}

async function studio(options: { client?: boolean } = {}) {
  const cf = cloudflare();
  const studioEnv: StudioApiEnv = {
    ...rawEnv,
    PX_DEPLOY_CLIENT: undefined,
    __OAUTH_FETCHER: cf.dash,
    ...(options.client === false ? {} : { PX_CLOUDFLARE_OAUTH_CLIENT_ID: "client-id", PX_CLOUDFLARE_OAUTH_CLIENT_SECRET: "client-secret" }),
  };
  const app = createStudioApiApp({ deploy: { sleep: async () => {}, fetch: cf.fetchApi } });
  const call = async (method: string, path: string, session: string, body?: unknown) =>
    app.fetch(
      new Request(`https://studio.test${path}`, {
        method,
        headers: { authorization: `Bearer ${session}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      studioEnv,
    );
  const person = async () => {
    const email = `s166-${short()}@example.test`;
    const signedUp = (await (await call("POST", "/api/auth/signup", "none", { email, password: "Password12345!", name: "Person" })).json()) as {
      token: string;
    };
    return { email, session: signedUp.token };
  };
  const owner = await person();
  const { id: orgId } = (await (await call("POST", "/api/orgs", owner.session, { name: "S166", slug: `s166-${short()}` })).json()) as { id: string };
  const start = async (session = owner.session, body: unknown = {}, org = orgId) => {
    const res = await call("POST", `/api/orgs/${org}/cloudflare-sign-in/start`, session, body);
    return new URL(((await res.json()) as { authorizeUrl: string }).authorizeUrl);
  };
  const callback = async (authorize: URL, session = owner.session, code = `code-${short()}`) => {
    const res = await call("GET", `/api/cloudflare/sign-in/callback?state=${authorize.searchParams.get("state")}&code=${code}`, session);
    expect(res.status).toBe(303);
    const location = res.headers.get("location")!;
    expect(location).toMatch(/^\/\?nav=connections&wizard=connect-cloudflare&/);
    const params = new URL(location, "https://studio.test").searchParams;
    return { signIn: params.get("signIn"), error: params.get("signInError") };
  };
  const connect = async (accountId = ONE, body: unknown = {}) => {
    const { signIn } = await callback(await start(owner.session, body));
    const res = await call("POST", `/api/cloudflare/sign-in/${signIn}/account`, owner.session, { accountId });
    expect(res.status).toBe(201);
    return signIn!;
  };
  const row = (tokenRef: string) => rawEnv.STUDIO_DB.prepare("SELECT * FROM deploy_tokens WHERE token_ref = ?").bind(tokenRef).first<Record<string, unknown>>();
  const age = (tokenRef: string, leftMs: number) =>
    rawEnv.STUDIO_DB.prepare("UPDATE deploy_tokens SET oauth_expires_at = ? WHERE token_ref = ?")
      .bind(new Date(Date.now() + leftMs).toISOString(), tokenRef)
      .run();
  const standIn = (tokenRef: string) => createStudioTokenResolver(rawEnv.STUDIO_DB, studioEnv)(tokenRef, { actor: "t", deployId: "d", action: "deploy" });
  const control = () => getStudioControlPlane(ONE, studioEnv, { sleep: async () => {}, fetch: cf.fetchApi });
  return { cf, app, env: studioEnv, call, person, owner, orgId, start, callback, connect, row, age, standIn, control };
}

describe("connecting Cloudflare by signing in", () => {
  it("without the operator's client there is no sign-in and the token list is as before", async () => {
    const s = await studio({ client: false });
    const start = await s.call("POST", `/api/orgs/${s.orgId}/cloudflare-sign-in/start`, s.owner.session, {});
    expect(start.status).toBe(404);
    expect(await (await s.call("GET", `/api/orgs/${s.orgId}/cloudflare-tokens`, s.owner.session)).json()).toEqual({ orgId: s.orgId, tokens: [] });
  });

  it("asks for the least scopes with PKCE, lets the person choose the account, and shows no token anywhere", async () => {
    const s = await studio();
    const authorize = await s.start();
    expect(authorize.origin + authorize.pathname).toBe("https://dash.cloudflare.com/oauth2/auth");
    expect(authorize.searchParams.get("scope")).toBe("account-settings.read workers-scripts.write d1.write queues.write offline_access");
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("redirect_uri")).toBe("https://studio.test/api/cloudflare/sign-in/callback");
    const { signIn } = await s.callback(authorize);
    expect(s.cf.state.tokenForms[0]!.get("code_verifier")!.length).toBeGreaterThan(40);

    // Not usable, and in no list, until an account is chosen.
    await expect(s.standIn(signIn!)).rejects.toThrow(/permission check/);
    const list = async () => (await s.call("GET", `/api/orgs/${s.orgId}/cloudflare-tokens`, s.owner.session)).text();
    expect(JSON.parse(await list())).toEqual({ orgId: s.orgId, tokens: [], signIn: true });
    const offered = await (await s.call("GET", `/api/cloudflare/sign-in/${signIn}`, s.owner.session)).text();
    expect(JSON.parse(offered)).toMatchObject({ orgId: s.orgId, accounts: s.cf.state.accounts });
    expect((await s.call("POST", `/api/cloudflare/sign-in/${signIn}/account`, s.owner.session, { accountId: "3".repeat(32) })).status).toBe(400);
    const chosen = await s.call("POST", `/api/cloudflare/sign-in/${signIn}/account`, s.owner.session, { accountId: TWO });
    const answer = await chosen.text();
    expect(chosen.status, answer).toBe(201);
    expect(JSON.parse(answer)).toMatchObject({ accountName: "Second account", token: { signedIn: true, accountId: TWO } });
    // Checked with reads of that account; the API-token check is never asked about a sign-in.
    expect(s.cf.state.api.some((r) => r.path.includes("tokens/verify"))).toBe(false);

    const audit = await rawEnv.STUDIO_DB.prepare("SELECT details_json FROM studio_audit_log WHERE org_id = ?").bind(s.orgId).all();
    const everything = [offered, answer, await list(), JSON.stringify(audit.results), JSON.stringify(await s.row(signIn!)), await s.standIn(signIn!)].join(
      "\n",
    );
    expect(everything).not.toMatch(/ACCESS-|REFRESH-/);
    expect((await s.call("GET", `/api/cloudflare/sign-in/${signIn}`, s.owner.session)).status).toBe(404);
  });

  it("a state works once, ends after ten minutes, and only in the session, for the person and with the role that began it", async () => {
    const s = await studio();
    const used = await s.start();
    expect((await s.callback(used)).signIn).toBeTruthy();
    expect(await s.callback(used)).toMatchObject({ signIn: null, error: "CLOUDFLARE_SIGN_IN_USED" });

    const other = await s.person();
    expect((await s.callback(await s.start(), other.session)).error).toBe("CLOUDFLARE_SIGN_IN_OTHER_SESSION");
    expect((await s.callback(await s.start(), "none")).error).toBe("CLOUDFLARE_SIGN_IN_OTHER_SESSION");
    const again = (await (await s.call("POST", "/api/auth/login", "none", { email: s.owner.email, password: "Password12345!" })).json()) as { token: string };
    expect(again.token).toBeTruthy();
    expect((await s.callback(await s.start(), again.token)).error).toBe("CLOUDFLARE_SIGN_IN_OTHER_SESSION");

    const late = await s.start();
    await rawEnv.STUDIO_DB.prepare("UPDATE cloudflare_sign_ins SET expires_at = ? WHERE org_id = ?").bind("2020-01-01T00:00:00.000Z", s.orgId).run();
    expect((await s.callback(late)).error).toBe("CLOUDFLARE_SIGN_IN_USED");

    // Nobody outside the organization starts one, sees one or finishes one.
    expect((await s.call("POST", `/api/orgs/${s.orgId}/cloudflare-sign-in/start`, other.session, {})).status).toBe(403);
    const { signIn } = await s.callback(await s.start());
    expect((await s.call("GET", `/api/cloudflare/sign-in/${signIn}`, other.session)).status).toBe(404);
    expect((await s.call("POST", `/api/cloudflare/sign-in/${signIn}/account`, other.session, { accountId: ONE })).status).toBe(404);

    // The role is lost while Cloudflare answers: nothing is kept, and the access is given back.
    const revokedBefore = s.cf.state.revoked;
    s.cf.state.onExchange = async () => {
      await rawEnv.STUDIO_DB.prepare("UPDATE studio_org_members SET role = 'viewer' WHERE org_id = ?").bind(s.orgId).run();
    };
    expect((await s.callback(await s.start())).error).toBe("FORBIDDEN_ROLE");
    expect(s.cf.state.revoked).toBe(revokedBefore + 1);
    expect((await s.call("POST", `/api/cloudflare/sign-in/${signIn}/account`, s.owner.session, { accountId: ONE })).status).toBe(403);
    expect((await s.call("POST", `/api/orgs/${s.orgId}/cloudflare-sign-in/start`, s.owner.session, {})).status).toBe(403);
  });

  it("two deploys at once renew once, and a deploy that runs keeps working when another one renewed", async () => {
    const s = await studio();
    const ref = await s.connect();
    const running = s.control();
    const token = await s.standIn(ref);
    await running.getScript(ONE, token, "app");
    await s.age(ref, 60_000);
    s.cf.state.renewalDelayMs = 100;
    await s.age(ref, 1_000);
    const [a, b] = await Promise.all([currentAccess(s.env, ref), currentAccess(s.env, ref)]);
    expect(a.accessToken).toBe(b.accessToken);
    expect(s.cf.state.renewals).toBe(1);
    // `running` still holds the access token the renewal ended: its next write is refused, and sent again with the new one.
    const before = s.cf.state.api.length;
    await running.putScriptSecret(ONE, token, "app", "NAME", "value").catch(() => {});
    const sent = s.cf.state.api.slice(before).filter((r) => r.method === "PUT");
    expect(sent.map((r) => r.token)).toEqual([expect.not.stringMatching(a.accessToken), a.accessToken]);
    expect(s.cf.state.renewals).toBe(1);
  });

  it("a missing right is passed on without a renewal, and its text does not hold the access token", async () => {
    const s = await studio();
    const ref = await s.connect();
    s.cf.state.refuse = (path) => path.includes("/workers/");
    const error = await s
      .control()
      .getScript(ONE, await s.standIn(ref), "app")
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(String(error)).toMatch(/403/);
    expect(JSON.stringify([String(error), error])).not.toContain("ACCESS-");
    expect(s.cf.state.renewals).toBe(0);
  });

  it("access taken away at Cloudflare: the first read says so, nothing is written, and the project asks to connect again", async () => {
    const s = await studio();
    const project = `s166-${short()}`;
    await rawEnv.STUDIO_DB.prepare("INSERT INTO projects (project_id, org_id, semantic_hash) VALUES (?, ?, 'x')").bind(project, s.orgId).run();
    const ref = await s.connect(ONE, { projectId: project });
    const token = await s.standIn(ref);
    s.cf.state.grants.clear();
    await expect(s.control().getScript(ONE, token, "app")).rejects.toMatchObject({ code: "CLOUDFLARE_ACCESS_ENDED" });
    expect(s.cf.state.api.every((r) => r.method === "GET")).toBe(true);
    expect(await s.row(ref)).toMatchObject({ status: "revoked", ciphertext: null });
    const envs = await rawEnv.STUDIO_DB.prepare("SELECT status FROM project_environments WHERE project_id = ?").bind(project).all<{ status: string }>();
    expect(envs.results.map((e) => e.status)).toEqual(["token_revoked", "token_revoked"]);
  });

  it("Cloudflare being down does not end a sign-in, and the access token is used while it lasts", async () => {
    const s = await studio();
    const ref = await s.connect();
    const down = { ...s.env, __OAUTH_FETCHER: (async () => new Response("down", { status: 503 })) as unknown as typeof fetch };
    await s.age(ref, 60_000);
    expect((await currentAccess(down, ref)).accessToken).toMatch(/^ACCESS-/);
    await s.age(ref, 0);
    await expect(currentAccess(down, ref)).rejects.toMatchObject({ code: "CLOUDFLARE_SIGN_IN_UNAVAILABLE" });
    expect((await currentAccess(s.env, ref)).accessToken).toMatch(/^ACCESS-/);
  });

  it("a stand-in works for its own account only, and one Studio did not make is worth nothing", async () => {
    const s = await studio();
    const ref = await s.connect(ONE);
    await expect(s.control().getScript(TWO, await s.standIn(ref), "app")).rejects.toMatchObject({ code: "CLOUDFLARE_OTHER_ACCOUNT" });
    const pasted = await s.call("POST", `/api/orgs/${s.orgId}/cloudflare-tokens/verify-and-save`, s.owner.session, {
      token: `cfsignin.${ref}.${"0".repeat(64)}`,
      accountId: ONE,
    });
    expect(pasted.status).toBe(403);
  });

  it("disconnect ends it at Cloudflare and here; when Cloudflare fails it still ends here and the answer says so", async () => {
    const s = await studio();
    const first = await s.connect();
    const done = await s.call("DELETE", `/api/orgs/${s.orgId}/cloudflare-tokens/${first}`, s.owner.session);
    expect(await done.json()).toMatchObject({ ok: true, revokedAtCloudflare: true });
    expect(s.cf.state.grants.size).toBe(0);

    const second = await s.connect();
    s.cf.state.revokeFails = true;
    const half = await s.call("DELETE", `/api/orgs/${s.orgId}/cloudflare-tokens/${second}`, s.owner.session);
    expect(await half.json()).toMatchObject({ ok: true, revokedAtCloudflare: false });
    expect(await s.row(second)).toMatchObject({ status: "revoked", ciphertext: null });
  });

  it("disconnected while a renewal runs: what Cloudflare just gave is given back", async () => {
    const s = await studio();
    const ref = await s.connect();
    await s.age(ref, 0);
    s.cf.state.renewalDelayMs = 150;
    const renewal = expect(currentAccess(s.env, ref)).rejects.toMatchObject({ code: "CLOUDFLARE_ACCESS_ENDED" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await s.call("DELETE", `/api/orgs/${s.orgId}/cloudflare-tokens/${ref}`, s.owner.session);
    await renewal;
    expect(s.cf.state.grants.size).toBe(0);
  });
});
