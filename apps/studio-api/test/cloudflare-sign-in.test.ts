import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { createStudioApiApp, getStudioControlPlane } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { createStudioTokenResolver, rotateDeployTokenKek } from "../src/security/token-vault.ts";
import { signInStandIn, tokenRefOfStandIn } from "../src/security/cloudflare-stand-in.ts";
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
    /** Runs when Cloudflare has made the new tokens, before its answer arrives; a throw loses the answer. */
    onRenewed: async () => {},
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
        const answer = issue(id);
        await state.onRenewed();
        return answer;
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

async function studio(options: { client?: boolean; env?: Partial<StudioApiEnv>; noFetch?: boolean } = {}) {
  const cf = cloudflare();
  const studioEnv: StudioApiEnv = {
    ...rawEnv,
    PX_DEPLOY_CLIENT: undefined,
    __OAUTH_FETCHER: cf.dash,
    ...(options.client === false ? {} : { PX_CLOUDFLARE_OAUTH_CLIENT_ID: "client-id", PX_CLOUDFLARE_OAUTH_CLIENT_SECRET: "client-secret" }),
    ...options.env,
  };
  const app = createStudioApiApp({ deploy: { sleep: async () => {}, ...(options.noFetch ? {} : { fetch: cf.fetchApi }) } });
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

/** Every statement like `which` fails until the returned function is called. */
function breakDb(on: StudioApiEnv, which: RegExp): () => void {
  const real = on.STUDIO_DB;
  on.STUDIO_DB = new Proxy(real, {
    get(db, key) {
      if (key === "prepare")
        return (sql: string) => {
          if (which.test(sql)) throw new Error("no answer");
          return db.prepare(sql);
        };
      const value = db[key as keyof typeof db] as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(db) : value;
    },
  });
  return () => {
    on.STUDIO_DB = real;
  };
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

  it("a person or an organization suspended while Cloudflare answers connects nothing, and the access is given back", async () => {
    const s = await studio();
    const { id: userId } = (await rawEnv.STUDIO_DB.prepare("SELECT user_id AS id FROM studio_org_members WHERE org_id = ?")
      .bind(s.orgId)
      .first<{ id: string }>())!;
    const suspend = (kind: string, id: string) =>
      rawEnv.STUDIO_DB.prepare("INSERT INTO studio_suspensions (kind, id, reason, suspended_at, suspended_by) VALUES (?, ?, 'test', ?, 'operator')")
        .bind(kind, id, new Date().toISOString())
        .run();
    const lift = () => rawEnv.STUDIO_DB.prepare("DELETE FROM studio_suspensions WHERE id IN (?, ?)").bind(userId, s.orgId).run();
    for (const [kind, id, code] of [
      ["organization", s.orgId, "ORGANIZATION_SUSPENDED"],
      ["person", userId, "ACCOUNT_SUSPENDED"],
    ] as const) {
      const [during, before] = [await s.start(), await s.start()];
      s.cf.state.onExchange = async () => void (await suspend(kind, id));
      expect(await s.callback(during)).toEqual({ signIn: null, error: code });
      expect(s.cf.state.grants.size).toBe(0);
      const asked = s.cf.state.tokenForms.length;
      expect(await s.callback(before)).toEqual({ signIn: null, error: code });
      expect(s.cf.state.tokenForms.length).toBe(asked);
      await lift();
    }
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

  it("a renewal whose answer was lost: Studio says so, then asks to connect again; it never goes on as if it had access", async () => {
    const s = await studio();
    const ref = await s.connect();
    await s.age(ref, 0);
    s.cf.state.onRenewed = async () => {
      throw new TypeError("connection lost");
    };
    await expect(currentAccess(s.env, ref)).rejects.toMatchObject({ code: "CLOUDFLARE_SIGN_IN_UNAVAILABLE" });
    s.cf.state.onRenewed = async () => {};
    // Disconnected now, Studio would not be sure that the access it never got has ended.
    expect((await s.row(ref))!.oauth_lock).toBe("unsure");
    await expect(currentAccess(s.env, ref)).rejects.toMatchObject({ code: "CLOUDFLARE_ACCESS_ENDED" });
    expect(await s.row(ref)).toMatchObject({ status: "revoked", ciphertext: null });
    await expect(s.standIn(ref)).rejects.toMatchObject({ code: "TOKEN_REVOKED" });
  });

  it("a renewal Studio could not save gives the new access back and asks to connect again", async () => {
    const s = await studio();
    const ref = await s.connect();
    await s.age(ref, 0);
    const db = rawEnv.STUDIO_DB;
    const failing = {
      ...s.env,
      STUDIO_DB: {
        prepare: (sql: string) => {
          if (sql.includes("SET ciphertext = ?")) throw new Error("D1 is down");
          return db.prepare(sql);
        },
      } as unknown as StudioApiEnv["STUDIO_DB"],
    };
    await expect(currentAccess(failing, ref)).rejects.toMatchObject({ code: "CLOUDFLARE_ACCESS_ENDED" });
    expect(s.cf.state.grants.size).toBe(0);
  });

  it("the key of the vault changes while a sign-in is renewed: whichever is first, the new tokens can be opened", async () => {
    const s = await studio();
    const next = "the-next-key-of-the-vault-0123456789abcdef";
    const from = Number(s.env.PX_TOKEN_KEK_VERSION ?? 1);
    const rotate = () =>
      rotateDeployTokenKek(rawEnv.STUDIO_DB, { fromKekVersion: from, fromKek: s.env.PX_TOKEN_KEK!, toKekVersion: from + 1, toKek: next, orgId: s.orgId });
    const after = { ...s.env, PX_TOKEN_KEK: next, PX_TOKEN_KEK_VERSION: String(from + 1), PX_TOKEN_KEK_MAP: { [from]: s.env.PX_TOKEN_KEK! } };

    // The change comes while Cloudflare makes the new tokens: they are saved with the old key, and open with the key map.
    const ref = await s.connect();
    await s.age(ref, 0);
    s.cf.state.onRenewed = async () => void (await rotate());
    const renewed = await currentAccess(s.env, ref);
    expect((await currentAccess(after, ref)).accessToken).toBe(renewed.accessToken);
    // Changing the key again takes the row that was left, so the old key can go.
    s.cf.state.onRenewed = async () => {};
    expect((await rotate()).rotatedTokenRefs).toEqual([ref]);
    expect((await currentAccess({ ...after, PX_TOKEN_KEK_MAP: {} }, ref)).accessToken).toBe(renewed.accessToken);

    // The renewal ends between the key change's read and its write: the old key is not written over the new tokens.
    const second = await s.connect();
    await s.age(second, 0);
    let once = true;
    const slow = {
      prepare: (sql: string) => {
        const statement = rawEnv.STUDIO_DB.prepare(sql);
        if (!sql.includes("SET wrapped_dek = ?")) return statement;
        return {
          bind: (...values: unknown[]) => ({
            run: async () => (once && ((once = false), await currentAccess(s.env, second)), statement.bind(...values).run()),
          }),
        };
      },
      batch: (statements: never[]) => rawEnv.STUDIO_DB.batch(statements),
    } as unknown as Parameters<typeof rotateDeployTokenKek>[0];
    const rotated = await rotateDeployTokenKek(slow, {
      fromKekVersion: from,
      fromKek: s.env.PX_TOKEN_KEK!,
      toKekVersion: from + 1,
      toKek: next,
      orgId: s.orgId,
    });
    // It looks again, and takes the new tokens too.
    expect(rotated.rotatedTokenRefs).toEqual([second]);
    expect((await currentAccess({ ...after, PX_TOKEN_KEK_MAP: {} }, second)).accessToken).toMatch(/^ACCESS-/);
  });

  it("the answer to a save was lost, but it was saved: the new access is kept", async () => {
    const s = await studio();
    const ref = await s.connect();
    await s.age(ref, 0);
    const db = rawEnv.STUDIO_DB;
    let lost = false;
    const flaky = {
      ...s.env,
      STUDIO_DB: {
        prepare: (sql: string) => {
          if (lost || !sql.includes("SET ciphertext = ?")) return db.prepare(sql);
          lost = true;
          return {
            bind: (...values: unknown[]) => ({
              run: async () => (
                await db
                  .prepare(sql)
                  .bind(...values)
                  .run(),
                Promise.reject(new Error("no answer"))
              ),
            }),
          };
        },
      } as unknown as StudioApiEnv["STUDIO_DB"],
    };
    const access = await currentAccess(flaky, ref);
    expect(lost).toBe(true);
    expect((await currentAccess(s.env, ref)).accessToken).toBe(access.accessToken);
    expect(s.cf.state.grants.size).toBe(1);
  });

  it("a disconnect whose row could not be written still tells Cloudflare; one after a lost renewal does not claim it is certain", async () => {
    const s = await studio();
    const ref = await s.connect();
    await rawEnv.STUDIO_DB.prepare("UPDATE deploy_tokens SET status = 'revoked' WHERE token_ref = ?").bind(ref).run(); // stopped halfway
    const done = await s.call("DELETE", `/api/orgs/${s.orgId}/cloudflare-tokens/${ref}`, s.owner.session);
    expect(await done.json()).toMatchObject({ ok: true, revokedAtCloudflare: true });
    expect(s.cf.state.grants.size).toBe(0);

    const second = await s.connect();
    await rawEnv.STUDIO_DB.prepare("UPDATE deploy_tokens SET oauth_lock = 'unsure' WHERE token_ref = ?").bind(second).run();
    const unsure = await s.call("DELETE", `/api/orgs/${s.orgId}/cloudflare-tokens/${second}`, s.owner.session);
    expect(await unsure.json()).toMatchObject({ ok: true, revokedAtCloudflare: false });
  });

  it("a person removed from the account: renewed once, then asked to connect again", async () => {
    const s = await studio();
    const ref = await s.connect();
    const client = s.control();
    const token = await s.standIn(ref);
    s.cf.state.refuse = () => true;
    for (let i = 0; i < 3; i += 1) await expect(client.getScript(ONE, token, "app")).rejects.toMatchObject({ code: "CLOUDFLARE_ACCESS_ENDED" });
    expect(s.cf.state.renewals).toBe(1);
  });

  it("the account is chosen in the session that began, and a check that stopped halfway blocks it for minutes only", async () => {
    const s = await studio();
    const { signIn } = await s.callback(await s.start());
    const again = (await (await s.call("POST", "/api/auth/login", "none", { email: s.owner.email, password: "Password12345!" })).json()) as { token: string };
    const choose = (session: string) => s.call("POST", `/api/cloudflare/sign-in/${signIn}/account`, session, { accountId: ONE });
    expect((await choose(again.token)).status).toBe(404);
    expect((await s.call("GET", `/api/cloudflare/sign-in/${signIn}`, again.token)).status).toBe(404);
    const seen = await (await s.call("GET", `/api/cloudflare/sign-in/${signIn}`, s.owner.session)).json();
    expect(Object.keys(seen as object).sort()).toEqual(["accounts", "orgId", "projectId", "replaceTokenRef", "tokenRef"]);
    const checkedUntil = (at: number) =>
      rawEnv.STUDIO_DB.prepare(
        "UPDATE deploy_tokens SET account_id = ?, oauth_choice_json = json_set(oauth_choice_json, '$.checkedUntil', ?) WHERE token_ref = ?",
      )
        .bind(TWO, at, signIn)
        .run();
    await checkedUntil(Date.now() + 60_000);
    expect((await choose(s.owner.session)).status).toBe(409);
    await checkedUntil(Date.now() - 1);
    // Another account is chosen while this one is checked (its time was over): this check connects nothing.
    s.cf.state.refuse = (path) => {
      if (path.includes("/queues")) taken = checkedUntil(Date.now() + 60_000);
      return false;
    };
    let taken: Promise<unknown> | undefined;
    expect((await choose(s.owner.session)).status).toBe(409);
    expect(await taken).toBeTruthy();
    s.cf.state.refuse = () => false;
    expect(await s.row(signIn!)).toMatchObject({ account_id: TWO, pending_at: expect.any(String) });
    await checkedUntil(Date.now() - 1);
    expect((await choose(s.owner.session)).status).toBe(201);
    expect((await s.row(signIn!))!.account_id).toBe(ONE);
  });

  it("a sign-in nobody finished ends after an hour, here and at Cloudflare", async () => {
    const s = await studio();
    const { signIn } = await s.callback(await s.start());
    await rawEnv.STUDIO_DB.prepare("UPDATE deploy_tokens SET pending_at = ? WHERE token_ref = ?").bind("2020-01-01T00:00:00.000Z", signIn).run();
    await s.call("GET", `/api/orgs/${s.orgId}/cloudflare-tokens`, s.owner.session);
    expect(await s.row(signIn!)).toMatchObject({ status: "revoked", ciphertext: null });
    expect(s.cf.state.grants.size).toBe(0);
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
    const forged = `cfsignin.${ref}.${Date.now() + 60_000}.${"0".repeat(64)}`;
    await expect(s.control().getScript(ONE, forged, "app")).rejects.toMatchObject({ code: "CLOUDFLARE_ACCESS_ENDED" });
  });

  it("a stand-in that got out is no token: another organization cannot save it or deploy with it, and it ends by itself", async () => {
    const s = await studio();
    const ref = await s.connect(ONE);
    const standIn = await s.standIn(ref);
    const other = await s.person();
    const { id: otherOrg } = (await (await s.call("POST", "/api/orgs", other.session, { name: "Other", slug: `o-${short()}` })).json()) as { id: string };
    const asked = s.cf.state.api.length;
    for (const [path, body] of [
      [`/api/orgs/${otherOrg}/cloudflare-tokens/verify-and-save`, { token: standIn, accountId: ONE }],
      [`/api/orgs/${otherOrg}/cloudflare-tokens/verify-and-save`, { token: `  ${standIn}`, accountId: ONE }],
      [`/api/orgs/${otherOrg}/cloudflare-tokens`, { token: standIn, accountId: ONE }],
    ] as const) {
      const answer = await s.call("POST", path, other.session, body);
      const text = await answer.text();
      expect(answer.status, text).toBe(422);
      expect(JSON.parse(text).error.code).toBe("INVALID_CLOUDFLARE_TOKEN");
      expect(text).not.toContain("cfsignin.");
    }
    expect(s.cf.state.api.length).toBe(asked);
    const saved = await rawEnv.STUDIO_DB.prepare("SELECT COUNT(*) AS n FROM deploy_tokens WHERE org_id = ?").bind(otherOrg).first<{ n: number }>();
    expect(saved!.n).toBe(0);

    const kek = s.env.PX_TOKEN_KEK;
    const now = Date.now();
    expect(await tokenRefOfStandIn(await signInStandIn(ref, kek, now), kek, now)).toBe(ref);
    expect(await tokenRefOfStandIn(await signInStandIn(ref, kek, now), kek, now + 60 * 60 * 1000)).toBeNull();
    expect(await tokenRefOfStandIn(await signInStandIn(ref, "the-key-of-another-studio-0123456789", now), kek, now)).toBeNull();
    // Its end is signed too.
    const [head, tokenRef, endsAt, signature] = standIn.split(".");
    expect(await tokenRefOfStandIn([head, tokenRef, Number(endsAt) + 1, signature].join("."), kek)).toBeNull();
  });

  it("with the fake deploy client the real Cloudflare is never asked", async () => {
    const real = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("the real one was asked", { status: 500 }));
    try {
      const fake = { PX_DEPLOY_CLIENT: "fake", PX_ENVIRONMENT: "test" };
      const none = await studio({ env: { ...fake, __OAUTH_FETCHER: undefined }, noFetch: true });
      const start = await none.call("POST", `/api/orgs/${none.orgId}/cloudflare-sign-in/start`, none.owner.session, {});
      expect(start.status).toBe(404);
      const half = await studio({ env: fake, noFetch: true });
      expect((await half.callback(await half.start())).error).toBe("CLOUDFLARE_SIGN_IN_FAILED");
      expect(half.cf.state.grants.size).toBe(0);
      expect(real).not.toHaveBeenCalled();
    } finally {
      real.mockRestore();
    }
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

  it("deleting the organization ends its sign-ins at Cloudflare, one whose account was not chosen too", async () => {
    const s = await studio();
    await s.connect();
    await s.callback(await s.start());
    expect(s.cf.state.grants.size).toBe(2);
    const done = await s.call("DELETE", `/api/orgs/${s.orgId}`, s.owner.session);
    const answer = (await done.json()) as Record<string, unknown>;
    expect(answer).toMatchObject({ finished: true });
    expect(answer).not.toHaveProperty("cloudflareNotConfirmed");
    expect(s.cf.state.grants.size).toBe(0);
    expect(await rawEnv.STUDIO_DB.prepare("SELECT 1 AS n FROM deploy_tokens WHERE org_id = ?").bind(s.orgId).first()).toBeNull();
  });

  it("a Cloudflare that does not confirm it does not hold the deletion up, and the answer says so", async () => {
    const s = await studio();
    await s.connect();
    s.cf.state.revokeFails = true;
    const done = await s.call("DELETE", `/api/orgs/${s.orgId}`, s.owner.session);
    const answer = (await done.json()) as { message: string };
    expect(answer).toMatchObject({ finished: true, cloudflareNotConfirmed: 1 });
    expect(answer.message).toContain("Cloudflare did not confirm");
    // Its first answer may have been lost: the same request says it again.
    const again = await (await s.call("DELETE", `/api/orgs/${s.orgId}`, s.owner.session)).json();
    expect(again).toMatchObject({ finished: true, cloudflareNotConfirmed: 1 });
    expect(await rawEnv.STUDIO_DB.prepare("SELECT 1 AS n FROM deploy_tokens WHERE org_id = ?").bind(s.orgId).first()).toBeNull();
  });

  it("a deletion that stopped before Cloudflare was told is not finished; until then the tokens open nothing, and the next try tells it", async () => {
    const s = await studio();
    const ref = await s.connect();
    const heal = breakDb(s.env, /UPDATE deploy_tokens SET status = 'revoked' WHERE token_ref/);
    const half = await s.call("DELETE", `/api/orgs/${s.orgId}`, s.owner.session);
    expect([half.status, ((await half.json()) as { finished: boolean }).finished]).toEqual([202, false]);
    heal();
    expect(s.cf.state.grants.size).toBe(1);
    await expect(currentAccess(s.env, ref)).rejects.toMatchObject({ code: "CLOUDFLARE_ACCESS_ENDED" });
    const done = await s.call("DELETE", `/api/orgs/${s.orgId}`, s.owner.session);
    expect([done.status, s.cf.state.grants.size, await s.row(ref)]).toEqual([200, 0, null]);
  });

  it("what Cloudflare did not confirm is said also when the purge fails, and when an operator finishes the deletion", async () => {
    const s = await studio();
    await s.connect();
    s.cf.state.revokeFails = true;
    let heal = breakDb(s.env, /FROM studio_project_purges WHERE org_id/);
    const half = await s.call("DELETE", `/api/orgs/${s.orgId}`, s.owner.session);
    expect([half.status, await half.json()]).toMatchObject([202, { finished: false, cloudflareNotConfirmed: 1 }]);
    heal();

    const t = await studio();
    await t.connect();
    t.cf.state.revokeFails = true;
    heal = breakDb(t.env, /UPDATE deploy_tokens SET status = 'revoked' WHERE token_ref/);
    expect((await t.call("DELETE", `/api/orgs/${t.orgId}`, t.owner.session)).status).toBe(202);
    heal();
    const { user } = (await (await t.call("GET", "/api/auth/me", t.owner.session)).json()) as { user: { id: string } };
    t.env.PX_PLATFORM_OPERATORS = user.id;
    const finished = await t.call("POST", "/api/admin/deletions/finish", t.owner.session, {});
    expect(await finished.json()).toEqual({ finished: true, left: 0, cloudflareNotConfirmed: 1 });
    const again = await (await t.call("DELETE", `/api/orgs/${t.orgId}`, t.owner.session)).json();
    expect(again).toMatchObject({ finished: true, cloudflareNotConfirmed: 1 });
  });

  it("a sign-in that is disconnected at the same moment leaves no row, and is not called confirmed", async () => {
    const s = await studio();
    const ref = await s.connect();
    const heal = breakDb(s.env, /UPDATE deploy_tokens SET status = 'revoked' WHERE token_ref/);
    expect((await s.call("DELETE", `/api/orgs/${s.orgId}`, s.owner.session)).status).toBe(202);
    heal();
    // What the disconnect writes last.
    await rawEnv.STUDIO_DB.prepare("UPDATE deploy_tokens SET ciphertext = NULL, iv = NULL, wrapped_dek = NULL, dek_iv = NULL WHERE token_ref = ?")
      .bind(ref)
      .run();
    const done = await s.call("DELETE", `/api/orgs/${s.orgId}`, s.owner.session);
    expect(await done.json()).toMatchObject({ finished: true, cloudflareNotConfirmed: 1 });
    expect(await s.row(ref)).toBeNull();
  });

  it("the organization is deleted while Cloudflare answers a sign-in: the access is given back", async () => {
    const s = await studio();
    const authorize = await s.start();
    s.cf.state.onExchange = async () => {
      expect((await s.call("DELETE", `/api/orgs/${s.orgId}`, s.owner.session)).status).toBe(200);
    };
    expect((await s.callback(authorize)).signIn).toBeNull();
    expect(s.cf.state.grants.size).toBe(0);
    expect(await rawEnv.STUDIO_DB.prepare("SELECT 1 AS n FROM deploy_tokens WHERE org_id = ?").bind(s.orgId).first()).toBeNull();
  });
});
