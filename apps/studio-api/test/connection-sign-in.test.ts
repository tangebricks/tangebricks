// Story 14.40: a sign-in to a connected account is finished by the person who began it, while they may still change the
// project's connections; its state works once and is written to no log; and signing in again follows the rules of saving.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { app as studioApp } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { giveOAuthClient } from "./oauth-client.ts";

const rawEnv = env as unknown as StudioApiEnv;
const db = rawEnv.STUDIO_DB as D1Like;

/** What the stand-in provider answers a token request with, and every request it got. */
let provider: { requests: URLSearchParams[]; answer: () => Response | Promise<Response> };
const TEST_ENV: StudioApiEnv = {
  ...rawEnv,
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  PX_VAULT_KEY: "studio-test-aes-gcm-256-vault-master-key-99887766",
  PX_CONN_KEY: "studio-test-sign-in-conn-key-2026",
  __OAUTH_FETCHER: (async (_input: unknown, init?: RequestInit) => {
    provider.requests.push(new URLSearchParams(String(init?.body ?? "")));
    return provider.answer();
  }) as unknown as typeof fetch,
} as StudioApiEnv;

const tokens = (extra: Record<string, unknown> = {}) =>
  Response.json({ access_token: "xoxb_signed_in_token_1234", token_type: "Bearer", expires_in: 3600, ...extra });

type Answer = { status: number; text: string; body: Record<string, any>; headers: Headers };
interface CallOptions {
  method?: string;
  cookie?: string;
  body?: unknown;
  headers?: Record<string, string>;
  host?: string;
  env?: StudioApiEnv;
}

async function call(path: string, options: CallOptions = {}): Promise<Answer> {
  const host = options.host ?? "https://example.test";
  const headers = new Headers(options.headers);
  if (options.cookie) headers.set("cookie", options.cookie);
  const method = options.method ?? (options.body !== undefined ? "POST" : "GET");
  if (options.cookie && method !== "GET" && !headers.has("origin")) headers.set("origin", host);
  if (options.body !== undefined) headers.set("content-type", "application/json");
  const res = await studioApp.fetch(
    new Request(`${host}${path}`, { method, headers, ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}) }),
    options.env ?? TEST_ENV,
  );
  const text = await res.text();
  let body: Record<string, any> = {};
  try {
    body = JSON.parse(text) as Record<string, any>;
  } catch {
    // not JSON
  }
  return { status: res.status, text, body, headers: res.headers };
}

interface Person {
  id: string;
  cookie: string;
}
interface World {
  project: string;
  orgId: string;
  owner: Person;
}

async function person(name: string): Promise<Person> {
  const email = `${name}-${crypto.randomUUID().slice(0, 8)}@example.com`;
  const password = "PersonPassword123!";
  expect((await call("/api/auth/sign-up/email", { body: { email, password, name } })).status).toBe(200);
  const signedIn = await call("/api/auth/sign-in/email", { body: { email, password } });
  return { id: signedIn.body.user.id as string, cookie: (signedIn.headers.get("set-cookie") ?? "").split(";")[0]! };
}

async function world(): Promise<World> {
  const owner = await person("owner");
  const project = `signin-${crypto.randomUUID().slice(0, 8)}`;
  const orgId = (await call("/api/orgs", { cookie: owner.cookie, body: { name: "Sign-in Org", slug: project } })).body.org.id as string;
  expect((await call(`/api/orgs/${orgId}/projects`, { cookie: owner.cookie, body: { project } })).status).toBe(201);
  for (const app of ["slack", "discord", "github", "google", "stripe"]) await giveOAuthClient(TEST_ENV, orgId, app);
  return { project, orgId, owner };
}

const join = (w: World, who: Person, role: string) =>
  db
    .prepare("INSERT INTO studio_org_members (org_id, user_id, role, created_at) VALUES (?, ?, ?, ?)")
    .bind(w.orgId, who.id, role, new Date().toISOString())
    .run();
const setRole = (w: World, who: Person, role: string) =>
  db.prepare("UPDATE studio_org_members SET role = ? WHERE org_id = ? AND user_id = ?").bind(role, w.orgId, who.id).run();
const leave = (w: World, who: Person) => db.prepare("DELETE FROM studio_org_members WHERE org_id = ? AND user_id = ?").bind(w.orgId, who.id).run();

const at = (w: World, who: Person, path: string, body: unknown = {}) => call(`/api/projects/${w.project}/${path}`, { cookie: who.cookie, body });
async function begin(w: World, who: Person, ref = "sec_slack", app = "slack"): Promise<string> {
  const res = await at(w, who, `connections/oauth/${app}/start`, { ref });
  expect(res.status, res.text).toBe(200);
  return res.body.state as string;
}
const back = (state: string, who: Person | null, options: CallOptions & { app?: string } = {}) =>
  call(`/api/connections/oauth/${options.app ?? "slack"}/callback?state=${encodeURIComponent(state)}&code=code_from_provider`, {
    ...(who ? { cookie: who.cookie } : {}),
    ...options,
  });

const saved = async (w: World) =>
  (await db.prepare("SELECT ref, app, auth_type, status, iv_b64 FROM px_connections WHERE project_id = ?").bind(w.project).all<Record<string, string>>())
    .results ?? [];
const audits = async (w: World) =>
  ((
    await db
      .prepare("SELECT action, status, actor_id, metadata_json, details_json FROM studio_audit_logs WHERE project_id = ?")
      .bind(w.project)
      .all<Record<string, string>>()
  ).results ?? []) as Array<Record<string, string>>;
const sandbox = (w: World) =>
  db
    .prepare(
      `INSERT INTO studio_sandboxes (sandbox_id, project_id, org_id, build_hash, code_hash, graph_hash, preview_url, created_at, expires_at)
       VALUES (?, ?, ?, 'b', 'c', 'g', 'https://sandbox.example', ?, ?)`,
    )
    .bind(`sb_${w.project}`, w.project, w.orgId, new Date().toISOString(), new Date(Date.now() + 3600_000).toISOString())
    .run();
const LIVE_KEY = ["sk", "live", "0123456789abcdefghij"].join("_");

beforeEach(() => {
  provider = { requests: [], answer: () => tokens() };
});

describe("who finishes a sign-in", () => {
  it("stores nothing when another person, or nobody, comes back from the provider", async () => {
    const w = await world();
    const colleague = await person("colleague");
    await join(w, colleague, "owner");
    const stranger = await person("stranger");
    for (const [who, status, code] of [
      [stranger, 403, "OAUTH_OTHER_PERSON"],
      [colleague, 403, "OAUTH_OTHER_PERSON"],
      [null, 401, "UNAUTHORIZED"],
    ] as const) {
      const state = await begin(w, w.owner);
      const res = await back(state, who);
      expect([res.status, res.body.error?.code]).toEqual([status, code]);
      // The address held a code: it can't be handed on to the person who began, either.
      expect((await back(state, w.owner)).body.error?.code).toBe("OAUTH_STATE_MISMATCH");
    }
    expect(provider.requests).toEqual([]);
    expect(await saved(w)).toEqual([]);
    const refused = (await audits(w)).filter((row) => row.action === "connection.oauth_connected");
    expect(refused.map((row) => [row.status, row.actor_id]).sort()).toEqual(
      [
        ["forbidden", colleague.id],
        ["forbidden", stranger.id],
      ].sort(),
    );
  });

  it("stores nothing when the person may no longer change the project's connections", async () => {
    const w = await world();
    const builder = await person("builder");
    await join(w, builder, "builder");
    const first = await begin(w, builder);
    await setRole(w, builder, "viewer");
    expect((await back(first, builder)).status).toBe(403);
    await setRole(w, builder, "builder");
    const second = await begin(w, builder);
    await leave(w, builder);
    expect((await back(second, builder)).status).toBe(403);
    expect(provider.requests).toEqual([]);
    expect(await saved(w)).toEqual([]);
  });

  it("stores nothing when the role is lost while the provider answers", async () => {
    const w = await world();
    const builder = await person("builder");
    await join(w, builder, "builder");
    const state = await begin(w, builder);
    provider.answer = async () => {
      await setRole(w, builder, "viewer");
      return tokens();
    };
    expect((await back(state, builder)).status).toBe(403);
    expect(await saved(w)).toEqual([]);
  });

  it("stores nothing when the project went to another organization the person is in", async () => {
    const w = await world();
    const state = await begin(w, w.owner);
    const other = (await call("/api/orgs", { cookie: w.owner.cookie, body: { name: "Other", slug: `${w.project}-b` } })).body.org.id as string;
    await db.prepare("UPDATE projects SET org_id = ? WHERE project_id = ?").bind(other, w.project).run();
    expect((await back(state, w.owner)).status).toBe(409);
    expect(provider.requests).toEqual([]);
    expect(await saved(w)).toEqual([]);
  });

  it("an MCP token can't finish one", async () => {
    const w = await world();
    const made = await call(`/api/orgs/${w.orgId}/mcp-tokens`, {
      cookie: w.owner.cookie,
      body: { clientName: "agent", projectId: w.project, scopes: ["read", "edit"] },
    });
    const state = await begin(w, w.owner);
    const res = await back(state, null, { headers: { authorization: `Bearer ${made.body.token as string}` } });
    expect([res.status, res.body.error?.code]).toEqual([403, "FORBIDDEN_AGENT_SECRET_ACCESS"]);
    expect(await saved(w)).toEqual([]);
  });

  it("the person who began it finishes it: after signing in to Studio again, after nine minutes, and for an agent's request", async () => {
    const w = await world();
    const asked = await at(w, w.owner, "connections/requests", { app: "Slack", reason: "to post a message", suggestedRef: "sec_asked" });
    expect(asked.status, asked.text).toBe(200);
    const state = await begin(w, w.owner, "sec_asked");
    await db
      .prepare("UPDATE studio_oauth_states SET expires_at = ? WHERE state = ?")
      .bind(new Date(Date.now() + 60_000).toISOString(), state)
      .run();
    const email = (await db.prepare('SELECT email FROM "user" WHERE id = ?').bind(w.owner.id).first<{ email: string }>())!.email;
    const again = await call("/api/auth/sign-in/email", { body: { email, password: "PersonPassword123!" } });
    const res = await back(state, { id: w.owner.id, cookie: (again.headers.get("set-cookie") ?? "").split(";")[0]! });
    expect(res.status, res.text).toBe(200);
    expect(await saved(w)).toMatchObject([{ ref: "sec_asked", app: "slack", auth_type: "oauth2" }]);
    const list = await call(`/api/projects/${w.project}/connections`, { cookie: w.owner.cookie });
    expect(list.body.connectionRequests).toEqual([]);
  });
});

describe("the page the provider sends the browser to", () => {
  const html = { headers: { accept: "text/html,application/xhtml+xml,*/*;q=0.8" } };

  it("says how the sign-in ended, and keeps its address out of caches and referrers", async () => {
    const w = await world();
    const done = await back(await begin(w, w.owner), w.owner, html);
    expect(done.status).toBe(200);
    expect(done.headers.get("content-type")).toContain("text/html");
    expect(done.text).toContain("Slack is connected");
    const other = await back(await begin(w, w.owner), await person("stranger"), html);
    expect(other.status).toBe(403);
    expect(other.text).toContain("someone else");
    const nobody = await back(await begin(w, w.owner), null, html);
    expect(nobody.status).toBe(401);
    expect(nobody.text).toContain("Sign in to Studio");
    const cancelled = await call("/api/connections/oauth/slack/callback?error=access_denied&state=st_x", html);
    expect(cancelled.status).toBe(400);
    for (const page of [done, other, nobody, cancelled]) {
      expect(page.headers.get("cache-control")).toBe("no-store");
      expect(page.headers.get("referrer-policy")).toBe("no-referrer");
      expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
      expect(page.text).not.toMatch(/code_from_provider|st_|xoxb/);
    }
  });

  it("shows an app name it does not know as text", async () => {
    const res = await call(`/api/connections/oauth/${encodeURIComponent("<img src=x>")}/callback?state=a&code=b`, html);
    expect(res.status).toBe(400);
    expect(res.text).not.toContain("<img");
  });

  it("a link opened from outside Studio does not go straight to the provider", async () => {
    const w = await world();
    const open = (site?: string) =>
      call(`/api/connections/oauth/slack/start?project=${w.project}&redirect=true`, {
        cookie: w.owner.cookie,
        headers: site ? { "sec-fetch-site": site } : {},
      });
    expect([(await open("same-origin")).status, (await open()).status]).toEqual([302, 302]);
    for (const site of ["cross-site", "same-site", "none"]) expect((await open(site)).status, site).toBe(200);
  });

  it("the provider sends the browser back to the address Studio's page is open at", async () => {
    const w = await world();
    const start = (headers: Record<string, string>) =>
      call(`/api/projects/${w.project}/connections/oauth/slack/start`, {
        host: "http://127.0.0.1:8787",
        cookie: w.owner.cookie,
        body: { ref: "sec_slack" },
        headers,
      });
    const callback = "/api/connections/oauth/slack/callback";
    const proxied = await start({ origin: "http://localhost:5173", "sec-fetch-site": "same-origin" });
    expect(proxied.body.redirectUri).toBe(`http://localhost:5173${callback}`);
    const elsewhere = await start({ origin: "http://localhost:5173", "sec-fetch-site": "same-site" });
    expect(elsewhere.body.redirectUri).toBe(`http://127.0.0.1:8787${callback}`);
    const plainHttp = await start({ origin: "http://localhost:5173" });
    expect(plainHttp.body.redirectUri).toBe(`http://localhost:5173${callback}`);
    const opened = await call(`/api/connections/oauth/slack/start?project=${w.project}`, {
      host: "http://127.0.0.1:8787",
      cookie: w.owner.cookie,
      headers: { referer: "http://localhost:5173/p/x/connections", "sec-fetch-site": "same-origin" },
    });
    expect(opened.body.redirectUri).toBe(`http://localhost:5173${callback}`);
    const foreign = await start({ origin: "https://evil.example", "sec-fetch-site": "same-origin" });
    expect(foreign.body.redirectUri).toBe(`http://127.0.0.1:8787${callback}`);
  });
});

describe("the state of a sign-in", () => {
  it("works once, also when it comes back twice at the same moment", async () => {
    const w = await world();
    const state = await begin(w, w.owner);
    const both = await Promise.all([back(state, w.owner), back(state, w.owner)]);
    expect(both.map((res) => res.status).sort()).toEqual([200, 400]);
    expect(provider.requests).toHaveLength(1);
  });

  it("ends after its ten minutes", async () => {
    const w = await world();
    const state = await begin(w, w.owner);
    await db
      .prepare("UPDATE studio_oauth_states SET expires_at = ? WHERE state = ?")
      .bind(new Date(Date.now() - 1000).toISOString(), state)
      .run();
    const res = await back(state, w.owner);
    expect([res.status, res.body.error?.code]).toEqual([400, "OAUTH_STATE_EXPIRED"]);
    expect(provider.requests).toEqual([]);
    expect(await saved(w)).toEqual([]);
  });

  it("another app's callback neither accepts it nor uses it up", async () => {
    const w = await world();
    const state = await begin(w, w.owner);
    expect((await back(state, w.owner, { app: "github" })).status).toBe(400);
    expect((await back(state, w.owner)).status).toBe(200);
  });

  it("signing in again asks for the connection's scopes, and records no state and no success before the sign-in", async () => {
    const w = await world();
    provider.answer = () => tokens({ scope: "chat:write,channels:read" });
    expect((await back(await begin(w, w.owner), w.owner)).status).toBe(200);
    const again = await at(w, w.owner, "connections/sec_slack/reauthorize");
    expect(again.status, again.text).toBe(200);
    expect(new URL(again.body.authorizationUrl).searchParams.get("scope")).toBe("chat:write channels:read");
    const rows = await audits(w);
    expect(rows.filter((row) => row.action === "connection.reauthorize").map((row) => row.status)).toEqual(["started"]);
    const states = (await db.prepare("SELECT state, code_verifier FROM studio_oauth_states WHERE project_id = ?").bind(w.project).all<Record<string, string>>())
      .results!;
    expect(states).toHaveLength(1);
    for (const secret of [states[0]!.state!, states[0]!.code_verifier!]) expect(JSON.stringify(rows)).not.toContain(secret);
  });

  it("signing in again without recorded scopes asks for the app's usual ones", async () => {
    const w = await world();
    expect((await at(w, w.owner, "connections", { ref: "sec_slack", app: " Slack ", authType: "bearer", value: "xoxb_typed_value_1" })).status).toBe(200);
    const usual = new URL((await at(w, w.owner, "connections/oauth/slack/start", { ref: "sec_other" })).body.authorizeUrl).searchParams.get("scope");
    const again = await at(w, w.owner, "connections/sec_slack/reauthorize");
    expect(again.status, again.text).toBe(200);
    expect(usual).toBeTruthy();
    expect(new URL(again.body.authorizationUrl).searchParams.get("scope")).toBe(usual);
  });

  it("a name that could not be saved can't begin a sign-in", async () => {
    const w = await world();
    for (const ref of ["", "x".repeat(129)]) {
      const res = await call(`/api/projects/${w.project}/connections/oauth/slack/start?ref=${ref}`, { cookie: w.owner.cookie, body: {} });
      expect([ref.length, res.status]).toEqual([ref.length, 422]);
    }
    expect((await at(w, w.owner, `connections/${"x".repeat(129)}/reauthorize`, { app: "slack" })).status).toBe(422);
  });
});

describe("what the provider answers", () => {
  it("is not passed on, and an answer that is no JSON or none at all is a failed sign-in", async () => {
    const w = await world();
    for (const answer of [
      () => new Response("internal trace: secret-detail", { status: 400 }),
      () => new Response("<html>secret-detail</html>", { status: 200 }),
      () => Response.json(null),
      () => Promise.reject(new Error("secret-detail")),
    ]) {
      provider.answer = answer;
      const res = await back(await begin(w, w.owner), w.owner);
      expect(res.status, res.text).toBe(400);
      expect(res.body.error.code).toMatch(/^OAUTH_TOKEN_/);
      expect(res.text).not.toContain("secret-detail");
    }
    provider.answer = () => Response.json({ error: "invalid_client", error_description: "secret-detail" }, { status: 401 });
    const named = await back(await begin(w, w.owner), w.owner);
    expect(named.text).toContain("invalid_client");
    expect(named.text).not.toContain("secret-detail");
    expect(await saved(w)).toEqual([]);
    provider.answer = () => tokens({ expires_in: 1e300 });
    const odd = await back(await begin(w, w.owner), w.owner);
    expect(odd.status, odd.text).toBe(200);
    expect(Date.parse(odd.body.connection.expiresAt)).toBeLessThan(Date.now() + 3_700_000);
  });
});

describe("a new value while re-authorizing follows the rules of saving", () => {
  it("refuses a live payment key while a sandbox is active, and a sign-in that brings one", async () => {
    const w = await world();
    const test = LIVE_KEY.replace("live", "test");
    for (const ref of ["sec_pay", "sec_pay_deployed"]) {
      expect((await at(w, w.owner, "connections", { ref, app: "stripe", authType: "apiKey", value: test })).status).toBe(200);
    }
    await sandbox(w);
    const before = await saved(w);
    for (const body of [
      { value: LIVE_KEY },
      { credentials: { apiKey: LIVE_KEY } },
      { value: "live_0123456789" },
      { credentials: { apiKey: `\n${LIVE_KEY}` } },
      { credentials: { nested: { key: "live_0123456789" } } },
      { credentials: { [LIVE_KEY]: "x" } },
    ]) {
      const res = await at(w, w.owner, "connections/sec_pay/reauthorize", body);
      expect([res.status, res.body.error?.code]).toEqual([403, "SANDBOX_LIVE_PAYMENTS_BLOCKED"]);
    }
    for (const credentials of [{ apiKey: `\t${LIVE_KEY}` }, { apiKey: "live_0123456789" }]) {
      expect((await at(w, w.owner, "connections", { ref: "sec_pay", app: "stripe", authType: "apiKey", credentials })).status).toBe(403);
    }
    provider.answer = () => tokens({ access_token: LIVE_KEY });
    const signedIn = await back(await begin(w, w.owner, "sec_pay_new", "stripe"), w.owner, { app: "stripe" });
    expect([signedIn.status, signedIn.body.error?.code]).toEqual([403, "SANDBOX_LIVE_PAYMENTS_BLOCKED"]);
    expect(await saved(w)).toEqual(before);
    expect((await at(w, w.owner, "connections/sec_pay/reauthorize", { value: test.replace("01", "99") })).status).toBe(200);
  });

  it("takes one that a sign-in for production only brings, and keeps it there", async () => {
    const w = await world();
    await sandbox(w);
    provider.answer = () => tokens({ access_token: LIVE_KEY });
    const started = await at(w, w.owner, "connections/oauth/stripe/start", { ref: "sec_pay", envScope: "production" });
    const signedIn = await back(started.body.state as string, w.owner, { app: "stripe" });
    expect(signedIn.status, signedIn.text).toBe(200);
    const kept = () => db.prepare("SELECT env_name, iv_b64 FROM px_connections WHERE project_id = ?").bind(w.project).first<Record<string, string>>();
    const before = await kept();
    expect(before!.env_name).toBe("production");
    // The same sign-in for every environment would take it along.
    const wider = await at(w, w.owner, "connections/oauth/stripe/start", { ref: "sec_pay", envScope: "all" });
    const refused = await back(wider.body.state as string, w.owner, { app: "stripe" });
    expect([refused.status, refused.body.error?.code]).toEqual([403, "SANDBOX_LIVE_PAYMENTS_BLOCKED"]);
    expect(await kept()).toEqual(before);
    // What a person reads in the browser after such a sign-in says what they can do instead.
    const again = await at(w, w.owner, "connections/oauth/stripe/start", { ref: "sec_pay", envScope: "all" });
    const page = await back(again.body.state as string, w.owner, { app: "stripe", headers: { accept: "text/html" } });
    expect(page.status).toBe(403);
    expect(page.text).toContain("This account takes real payments");
    expect(page.text).toContain("A sandbox can only use test keys. Connect a test account, or connect this one for production only.");
    expect(page.text).not.toContain(LIVE_KEY);
  });

  it("refuses a live payment key for a connection saved for the sandbox, with no sandbox active", async () => {
    const w = await world();
    const sandboxed = { ref: "sec_pay", app: "stripe", authType: "apiKey", envScope: "sandbox", value: LIVE_KEY.replace("live", "test") };
    expect((await at(w, w.owner, "connections", sandboxed)).status).toBe(200);
    expect((await at(w, w.owner, "connections/sec_pay/reauthorize", { value: LIVE_KEY })).status).toBe(403);
  });

  it("refuses the fields saving refuses", async () => {
    const w = await world();
    expect((await at(w, w.owner, "connections", { ref: "sec_key", app: "custom", value: "value_aaaaaaaa" })).status).toBe(200);
    const before = await saved(w);
    for (const body of [
      { value: "v", authType: "anything" },
      { credentials: ["a"] },
      { credentials: null },
      { value: "v".repeat(8193) },
      { value: "v", app: "a".repeat(121) },
    ]) {
      const res = await at(w, w.owner, "connections/sec_key/reauthorize", body);
      expect([JSON.stringify(body).slice(0, 40), res.status]).toEqual([JSON.stringify(body).slice(0, 40), 422]);
    }
    expect(await saved(w)).toEqual(before);
  });
});

describe("requests and tests of a connection", () => {
  it("saving closes the app's request whatever the letters, and two requests at one moment are two", async () => {
    const w = await world();
    const asked = await Promise.all(
      Array.from({ length: 5 }, () => at(w, w.owner, "connections/requests", { app: "Slack", reason: "to post", suggestedRef: "sec_slack" })),
    );
    expect(asked.map((res) => res.status)).toEqual([200, 200, 200, 200, 200]);
    expect((await at(w, w.owner, "connections", { ref: "sec_slack", app: "Slack", authType: "bearer", value: "xoxb_typed_value_1" })).status).toBe(200);
    const list = await call(`/api/projects/${w.project}/connections`, { cookie: w.owner.cookie });
    expect(list.body.connectionRequests).toEqual([]);
  });

  it("testing a connection leaves the status of a value saved meanwhile alone", async () => {
    const w = await world();
    expect((await at(w, w.owner, "connections", { ref: "sec_key", app: "custom", value: "value_aaaaaaaa" })).status).toBe(200);
    await db.prepare("UPDATE px_connections SET expires_at = '2020-01-01T00:00:00.000Z' WHERE project_id = ?").bind(w.project).run();
    // The new value is saved after the test read the old one and before it writes what it found.
    let rotated = false;
    const racing = new Proxy(db as unknown as Record<string, any>, {
      get(target, key) {
        const value = target[key as string];
        if (typeof value !== "function") return value;
        if (key !== "prepare") return value.bind(target);
        return (sql: string) => {
          const statement = target.prepare(sql);
          if (!sql.includes("ciphertext_b64, iv_b64, status, expires_at FROM px_connections")) return statement;
          return {
            bind: (...values: unknown[]) => ({
              first: async () => {
                const row = await statement.bind(...values).first();
                expect((await at(w, w.owner, "connections", { ref: "sec_key", app: "custom", value: "value_bbbbbbbb" })).status).toBe(200);
                rotated = true;
                return row;
              },
            }),
          };
        };
      },
    });
    const res = await call(`/api/projects/${w.project}/connections/sec_key/test`, {
      cookie: w.owner.cookie,
      body: {},
      env: { ...TEST_ENV, STUDIO_DB: racing } as unknown as StudioApiEnv,
    });
    expect(rotated).toBe(true);
    expect([res.status, res.body.error?.code]).toEqual([409, "SECRET_CHANGED_MEANWHILE"]);
    const list = await call(`/api/projects/${w.project}/connections`, { cookie: w.owner.cookie });
    expect(list.body.connections).toMatchObject([{ ref: "sec_key", status: "connected" }]);
    const metadata = await db.prepare("SELECT status FROM studio_connections_metadata WHERE project_id = ?").bind(w.project).first();
    expect(metadata).toEqual({ status: "connected" });
  });
});
