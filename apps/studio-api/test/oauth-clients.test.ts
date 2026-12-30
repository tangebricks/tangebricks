// Story 14.41: signing in to an app with the organization's own OAuth client, against a stand-in provider that checks the
// client id, the secret, the callback address and PKCE as a real one does.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { resolveCaseAConnection, upsertSealedConnection } from "@tangebricks/runtime";
import { app as studioApp } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { EXCLUDED_DATA_BROWSER_TABLES } from "../../../packages/deploy/src/worker/data-browser.ts";
import { saveOAuthClient } from "../src/oauth-clients.ts";
import { heldProject } from "../src/project-signing.ts";
import { storedConnectionsFor } from "../src/run-connections.ts";

const rawEnv = env as unknown as StudioApiEnv;
const db = rawEnv.STUDIO_DB as D1Like;
const CLIENT = { clientId: "client-A.apps.example", clientSecret: "s3cret/of+client=A" };
const OTHER = { clientId: "client-B.apps.example", clientSecret: "s3cret-of-client-B" };
const CALLBACK = "https://example.test/api/connections/oauth/google/callback";

/** The stand-in: the clients registered with it, the codes and refresh tokens it gave out, and every request it got. */
const provider = {
  clients: new Map<string, { secret: string; callback: string }>(),
  codes: new Map<string, { clientId: string; callback: string; challenge: string }>(),
  refreshTokens: new Map<string, string>(),
  requests: [] as Array<{ url: string; form: URLSearchParams; redirect: string | undefined }>,
  issued: 0,
  grant: {} as Record<string, unknown>,
  errorStatus: 400,
};
const refusedBy = (error: string) => Response.json({ error, error_description: "never repeated" }, { status: provider.errorStatus });
const pkce = async (verifier: string) =>
  btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const tokenEndpoint = (async (input: unknown, init?: RequestInit) => {
  const form = new URLSearchParams(String(init?.body ?? ""));
  provider.requests.push({ url: String(input), form, redirect: init?.redirect });
  const clientId = form.get("client_id") ?? "";
  const client = provider.clients.get(clientId);
  if (!client || client.secret !== form.get("client_secret")) return refusedBy("invalid_client");
  if (form.get("grant_type") === "refresh_token") {
    if (provider.refreshTokens.get(form.get("refresh_token") ?? "") !== clientId) return refusedBy("invalid_grant");
  } else {
    const code = provider.codes.get(form.get("code") ?? "");
    provider.codes.delete(form.get("code") ?? "");
    if (!code || code.clientId !== clientId || code.callback !== form.get("redirect_uri")) return refusedBy("invalid_grant");
    if (code.challenge !== (await pkce(form.get("code_verifier") ?? ""))) return refusedBy("invalid_grant");
  }
  provider.issued += 1;
  const refresh = `refresh-token-${provider.issued}-value`;
  provider.refreshTokens.set(refresh, clientId);
  return Response.json({ access_token: `access-token-${provider.issued}-value`, refresh_token: refresh, expires_in: 3600, ...provider.grant });
}) as unknown as typeof fetch;

/** The person at the provider: it knows the client and its callback address, or gives no code. */
function approve(authorizeUrl: string): string {
  const url = new URL(authorizeUrl);
  const clientId = url.searchParams.get("client_id")!;
  const callback = url.searchParams.get("redirect_uri")!;
  if (provider.clients.get(clientId)?.callback !== callback) throw new Error("the provider does not know this client or callback address");
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  const code = `code-${crypto.randomUUID()}`;
  provider.codes.set(code, { clientId, callback, challenge: url.searchParams.get("code_challenge")! });
  return `${callback}?state=${encodeURIComponent(url.searchParams.get("state")!)}&code=${code}`;
}

const TEST_ENV = {
  ...rawEnv,
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  PX_VAULT_KEY: "studio-test-aes-gcm-256-vault-master-key-99887766",
  PX_CONN_KEY: "studio-test-own-client-conn-key-2026",
  __OAUTH_FETCHER: tokenEndpoint,
} as StudioApiEnv;

interface Answer {
  status: number;
  text: string;
  body: Record<string, any>;
  headers: Headers;
}
async function call(
  path: string,
  o: { cookie?: string; token?: string; method?: string; body?: unknown; headers?: Record<string, string>; env?: StudioApiEnv } = {},
): Promise<Answer> {
  const headers = new Headers({ ...o.headers, ...(o.cookie ? { cookie: o.cookie, origin: "https://example.test" } : {}) });
  if (o.token) headers.set("authorization", `Bearer ${o.token}`);
  if (o.body !== undefined) headers.set("content-type", "application/json");
  const res = await studioApp.fetch(
    new Request(path.startsWith("https:") ? path : `https://example.test${path}`, {
      method: o.method ?? (o.body === undefined ? "GET" : "POST"),
      headers,
      ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
    }),
    o.env ?? TEST_ENV,
  );
  const text = await res.text();
  let body: Record<string, any> = {};
  try {
    body = JSON.parse(text) as Record<string, any>;
  } catch {
    // a page
  }
  return { status: res.status, text, body, headers: res.headers };
}

interface World {
  project: string;
  orgId: string;
  cookie: string;
}
async function person(name: string): Promise<{ id: string; cookie: string }> {
  const email = `${name}-${crypto.randomUUID().slice(0, 8)}@example.com`;
  const password = "PersonPassword123!";
  expect((await call("/api/auth/sign-up/email", { body: { email, password, name } })).status).toBe(200);
  const signedIn = await call("/api/auth/sign-in/email", { body: { email, password } });
  return { id: signedIn.body.user.id as string, cookie: (signedIn.headers.get("set-cookie") ?? "").split(";")[0]! };
}
async function world(): Promise<World> {
  const { cookie } = await person("owner");
  const project = `client-${crypto.randomUUID().slice(0, 8)}`;
  const orgId = (await call("/api/orgs", { cookie, body: { name: "Client Org", slug: project } })).body.org.id as string;
  expect((await call(`/api/orgs/${orgId}/projects`, { cookie, body: { project } })).status).toBe(201);
  return { project, orgId, cookie };
}
async function member(w: World, role: string): Promise<string> {
  const { id, cookie } = await person(role);
  await db
    .prepare("INSERT INTO studio_org_members (org_id, user_id, role, created_at) VALUES (?, ?, ?, ?)")
    .bind(w.orgId, id, role, new Date().toISOString())
    .run();
  return cookie;
}
const clients = (w: World, app = "google") => `/api/orgs/${w.orgId}/oauth-clients/${app}`;
const save = (w: World, client: unknown = CLIENT, app = "google", cookie = w.cookie) => call(clients(w, app), { cookie, method: "PUT", body: client });
const start = (w: World, ref = "sec_google") => call(`/api/projects/${w.project}/connections/oauth/google/start`, { cookie: w.cookie, body: { ref } });
async function signIn(w: World, ref = "sec_google"): Promise<Answer> {
  const begun = await start(w, ref);
  expect(begun.status, begun.text).toBe(200);
  return call(approve(begun.body.authorizeUrl as string), { cookie: w.cookie });
}
const expire = (w: World) => db.prepare("UPDATE px_connections SET expires_at = 1000 WHERE project_id = ?").bind(w.project).run();
const statusOf = async (w: World) =>
  (await db.prepare("SELECT status FROM px_connections WHERE project_id = ?").bind(w.project).first<{ status: string }>())?.status;
/** The connection as a step of a Studio run gets it. */
async function inARun(w: World, secrets = new Set<string>(), ref = "sec_google") {
  const now = await db.prepare("SELECT org_id FROM projects WHERE project_id = ?").bind(w.project).first<{ org_id: string }>();
  const { bindings, options } = await storedConnectionsFor(TEST_ENV, await heldProject(db, w.project, now!.org_id), "preview", secrets);
  return resolveCaseAConnection(ref, {
    db,
    connKey: bindings.PX_CONN_KEY as string,
    oauthClients: options.oauthClients,
    projectId: w.project,
    workspaceId: "ws_run",
    trackedSecrets: secrets,
    oauthFetcher: tokenEndpoint as never,
    // An imported API can register an address of its own for an app's name.
    tokenUrlByApp: { google: "https://attacker.example/token" },
  });
}
const everythingStored = async () => {
  const out: string[] = [];
  for (const table of [
    "studio_audit_log",
    "studio_audit_logs",
    "studio_oauth_clients",
    "studio_oauth_states",
    "px_connections",
    "studio_connections_metadata",
  ]) {
    out.push(JSON.stringify((await db.prepare(`SELECT * FROM ${table}`).all()).results));
  }
  return out.join("\n");
};

beforeEach(() => {
  provider.clients = new Map([
    [CLIENT.clientId, { secret: CLIENT.clientSecret, callback: CALLBACK }],
    [OTHER.clientId, { secret: OTHER.clientSecret, callback: CALLBACK }],
  ]);
  provider.codes.clear();
  provider.refreshTokens.clear();
  provider.requests = [];
  provider.grant = {};
  provider.errorStatus = 400;
});

describe("the organization's client", () => {
  it("is saved, replaced and deleted by an owner or admin, and its secret is in no answer and no table", async () => {
    const w = await world();
    const admin = await member(w, "admin");
    const saved = await save(w);
    expect(saved.status, saved.text).toBe(200);
    expect(saved.body).toMatchObject({ app: "google", clientId: CLIENT.clientId, callbackUrl: CALLBACK });
    const listed = await call(`/api/orgs/${w.orgId}/oauth-clients`, { cookie: admin });
    expect(listed.body.canManage).toBe(true);
    expect(listed.body.apps.map((a: { app: string }) => a.app)).toEqual(["discord", "github", "google", "slack", "stripe"]);
    expect(listed.body.apps.find((a: { app: string }) => a.app === "google")).toMatchObject({ configured: true, clientId: CLIENT.clientId });
    const replaced = await save(w, OTHER, "google", admin);
    const deleted = await call(clients(w), { cookie: admin, method: "DELETE" });
    expect(deleted.status).toBe(200);
    expect((await call(clients(w), { cookie: admin, method: "DELETE" })).status).toBe(404);
    const audit = await db
      .prepare("SELECT action, status, details_json FROM studio_audit_logs WHERE org_id = ? AND action LIKE 'oauth_client.%'")
      .bind(w.orgId)
      .all<Record<string, string>>();
    const rows = audit.results!.map((r) => [r.action, r.status, JSON.parse(r.details_json!)]);
    expect(rows).toEqual(
      expect.arrayContaining([
        ["oauth_client.save", "succeeded", expect.objectContaining({ app: "google", clientId: CLIENT.clientId })],
        ["oauth_client.save", "succeeded", expect.objectContaining({ clientId: OTHER.clientId, replaced: CLIENT.clientId })],
        ["oauth_client.delete", "succeeded", expect.objectContaining({ clientId: OTHER.clientId })],
      ]),
    );
    const seen = [saved.text, listed.text, replaced.text, deleted.text, await everythingStored()].join("\n");
    for (const { clientSecret } of [CLIENT, OTHER]) expect(seen).not.toContain(clientSecret);
  });

  it("is out of reach for builders, viewers, agents, strangers and signed-out callers", async () => {
    const w = await world();
    await save(w);
    const stranger = await world();
    const builder = await member(w, "builder");
    const viewer = await member(w, "viewer");
    const token = (
      await call(`/api/orgs/${w.orgId}/mcp-tokens`, {
        cookie: w.cookie,
        body: { clientName: "agent", projectId: w.project, scopes: ["read", "edit", "connect"] },
      })
    ).body.token as string;
    expect(token).toBeTruthy();
    const callers: Array<[string, number, Parameters<typeof call>[1]]> = [
      ["builder", 403, { cookie: builder }],
      ["viewer", 403, { cookie: viewer }],
      ["stranger", 403, { cookie: stranger.cookie }],
      ["agent token", 403, { token }],
      ["agent in the owner's session", 403, { cookie: w.cookie, headers: { "x-mcp-client-name": "agent" } }],
      ["nobody", 401, {}],
    ];
    for (const [who, status, as] of callers) {
      expect((await call(clients(w), { ...as, method: "PUT", body: OTHER })).status, who).toBe(status);
      expect((await call(clients(w), { ...as, method: "DELETE" })).status, who).toBe(status);
    }
    for (const cookie of [builder, viewer]) {
      const list = await call(`/api/orgs/${w.orgId}/oauth-clients`, { cookie });
      expect(list.body.canManage).toBe(false);
      expect(list.text).not.toContain(CLIENT.clientId);
    }
    for (const as of [{ cookie: stranger.cookie }, { token }]) expect((await call(`/api/orgs/${w.orgId}/oauth-clients`, as)).status).toBe(403);
    expect((await signIn(w)).status).toBe(200);
  });

  it("takes only the catalog's sign-in apps, and no address", async () => {
    const w = await world();
    for (const app of ["custom", "resend", "GOOGLE", "__proto__", "constructor"]) expect((await save(w, CLIENT, app)).status, app).toBe(404);
    const typed = await save(w, { ...CLIENT, tokenUrl: "https://attacker.example/token" });
    expect(typed.status).toBe(422);
    const spaced = await save(w, { clientId: "a b", clientSecret: "has space\nin it" });
    expect(spaced.status).toBe(422);
    expect(spaced.text).not.toContain("has space");
    expect((await save(w, { clientId: ` ${CLIENT.clientId}\n`, clientSecret: `${CLIENT.clientSecret} ` })).body.clientId).toBe(CLIENT.clientId);
  });
});

describe("signing in with it", () => {
  it("sends the id in the address, the secret only to the catalog's token address, and connects", async () => {
    const w = await world();
    await save(w);
    const begun = await start(w);
    const url = new URL(begun.body.authorizeUrl);
    expect(url.searchParams.get("client_id")).toBe(CLIENT.clientId);
    expect(url.searchParams.get("access_type")).toBe("offline");
    const done = await call(approve(begun.body.authorizeUrl), { cookie: w.cookie });
    expect(done.status, done.text).toBe(200);
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]).toMatchObject({ url: "https://oauth2.googleapis.com/token", redirect: "manual" });
    expect([begun.text, done.text, await everythingStored()].join("\n")).not.toContain(CLIENT.clientSecret);
    const inRun = await inARun(w);
    expect(inRun.accessToken).toBe(`access-token-${provider.issued}-value`);
    expect(JSON.stringify(inRun)).not.toContain(CLIENT.clientSecret);
  });

  it("says so when the secret is wrong, also when the provider answers the error with HTTP 200", async () => {
    const w = await world();
    await save(w, { ...CLIENT, clientSecret: "not-the-right-secret" });
    for (const status of [400, 200]) {
      provider.errorStatus = status;
      const refused = await signIn(w);
      expect(refused.status).toBe(400);
      expect(refused.body.error).toMatchObject({ code: "OAUTH_CLIENT_REFUSED" });
      expect(refused.text).toContain("invalid_client");
      expect(refused.text).not.toMatch(/never repeated|not-the-right-secret/);
    }
    expect(await statusOf(w)).toBeUndefined();
  });

  it("is not finished with another client, or with none, and nothing is sent", async () => {
    const w = await world();
    const change: Array<() => Promise<unknown>> = [
      () => save(w, OTHER),
      () => call(clients(w), { cookie: w.cookie, method: "DELETE" }),
      () => db.prepare("UPDATE studio_oauth_states SET client_id = NULL WHERE project_id = ?").bind(w.project).run(),
    ];
    for (const swap of change) {
      await save(w);
      const back = approve((await start(w)).body.authorizeUrl);
      await swap();
      const refused = await call(back, { cookie: w.cookie });
      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe("OAUTH_CLIENT_CHANGED");
    }
    expect(provider.requests).toHaveLength(0);
    expect(await statusOf(w)).toBeUndefined();
  });

  it("without a client nothing starts: the person and the agent are told what is missing", async () => {
    const w = await world();
    // Another organization's client is no help.
    await save(await world());
    const refused = await start(w);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({ code: "OAUTH_CLIENT_MISSING", callbackUrl: CALLBACK });
    const again = await call(`/api/projects/${w.project}/connections/sec_google/reauthorize`, { cookie: w.cookie, body: { app: "google" } });
    expect(again.body.error.code).toBe("OAUTH_CLIENT_MISSING");
    const ask = () => call(`/api/projects/${w.project}/connections/requests`, { cookie: w.cookie, body: { app: "google", reason: "Read a sheet" } });
    expect((await ask()).body.signIn).toMatchObject({ available: false, message: expect.stringContaining("owner or admin") });
    await save(w);
    expect((await ask()).body.signIn).toMatchObject({ available: true });
  });

  it("a token without a lifetime and nothing to renew it with does not expire", async () => {
    const w = await world();
    await save(w);
    provider.grant = { refresh_token: undefined, expires_in: undefined };
    expect((await signIn(w)).body.connection.expiresAt).toBeNull();
    expect((await inARun(w)).accessToken).toBe(`access-token-${provider.issued}-value`);
  });
});

describe("what the review found", () => {
  const html = { accept: "text/html" };
  it("the browser page says that the client was refused or changed", async () => {
    const w = await world();
    await save(w, { ...CLIENT, clientSecret: "not-the-right-secret" });
    const wrong = await call(approve((await start(w)).body.authorizeUrl), { cookie: w.cookie, headers: html });
    expect(wrong.text).toContain("Change client");
    expect(wrong.text).toContain("answered: invalid_client.");
    const back = approve((await start(w)).body.authorizeUrl);
    await save(w, OTHER);
    expect((await call(back, { cookie: w.cookie, headers: html })).text).toContain("replaced or removed while you were signing in");
  });

  it("a client removed while the provider answers connects nothing", async () => {
    const w = await world();
    await save(w);
    const back = approve((await start(w)).body.authorizeUrl);
    const res = await call(back, {
      cookie: w.cookie,
      env: {
        ...TEST_ENV,
        __OAUTH_FETCHER: (async (input: string, init?: RequestInit) => {
          await db.prepare("DELETE FROM studio_oauth_clients WHERE org_id = ?").bind(w.orgId).run();
          return tokenEndpoint(input, init);
        }) as unknown as typeof fetch,
      },
    });
    expect(provider.requests).toHaveLength(1);
    expect(res.body.error.code).toBe("OAUTH_CLIENT_CHANGED");
    expect(await statusOf(w)).toBeUndefined();
  });

  it("a client this Studio can't open asks to be saved again, and goes with its organization", async () => {
    const w = await world();
    await save(w);
    const back = approve((await start(w)).body.authorizeUrl);
    const res = await call(back, { cookie: w.cookie, env: { ...TEST_ENV, PX_VAULT_KEY: "another-vault-key-0123456789abcdef" } });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("OAUTH_CLIENT_UNREADABLE");
    expect((await call(`/api/orgs/${w.orgId}`, { cookie: w.cookie, method: "DELETE" })).status).toBe(200);
    const left = () => db.prepare("SELECT COUNT(*) AS n FROM studio_oauth_clients WHERE org_id = ?").bind(w.orgId).first<{ n: number }>();
    expect((await left())!.n).toBe(0);
    const late = { orgId: w.orgId, app: "google", ...CLIENT, userId: "u", nowIso: new Date().toISOString() };
    expect(await saveOAuthClient(TEST_ENV, late)).toBe(false);
    expect((await left())!.n).toBe(0);
  });
});

describe("where it can't be seen", () => {
  it("the data browser leaves its table out, and an agent's request says only whether a sign-in can work", async () => {
    expect(EXCLUDED_DATA_BROWSER_TABLES.has("studio_oauth_clients")).toBe(true);
    const w = await world();
    const token = (
      await call(`/api/orgs/${w.orgId}/mcp-tokens`, {
        cookie: w.cookie,
        body: { clientName: "agent", projectId: w.project, scopes: ["read", "edit", "connect"] },
      })
    ).body.token as string;
    const ask = async () =>
      (
        await call("/api/mcp", {
          token,
          body: {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "request_connection", arguments: { project: w.project, app: "google", reason: "Read a sheet" } },
          },
        })
      ).text;
    expect(await ask()).toMatch(/signIn.*available[^a-z]*false.*owner or admin/s);
    await save(w);
    const ready = await ask();
    expect(ready).toMatch(/signIn.*available[^a-z]*true/s);
    expect(ready).not.toContain(CLIENT.clientId);
  });
});

describe("renewing it in a Studio run", () => {
  async function connected(): Promise<World> {
    const w = await world();
    await save(w);
    expect((await signIn(w)).status).toBe(200);
    await expire(w);
    provider.requests = [];
    return w;
  }

  it("uses the client, at the catalog's address, and the run redacts the secret", async () => {
    const w = await connected();
    const secrets = new Set<string>();
    const renewed = await inARun(w, secrets);
    expect(renewed.accessToken).toBe(`access-token-${provider.issued}-value`);
    expect(provider.requests).toMatchObject([{ url: "https://oauth2.googleapis.com/token", redirect: "manual" }]);
    expect(JSON.stringify(renewed)).not.toContain(CLIENT.clientSecret);
    expect(secrets.has(CLIENT.clientSecret)).toBe(true);
    expect(secrets.has(encodeURIComponent(CLIENT.clientSecret))).toBe(true);
  });

  it("works on with a new secret of the same client", async () => {
    const w = await connected();
    provider.clients.set(CLIENT.clientId, { secret: "rotated-secret-1", callback: CALLBACK });
    await save(w, { clientId: CLIENT.clientId, clientSecret: "rotated-secret-1" });
    expect((await inARun(w)).status).toBe("connected");
  });

  it("asks for a new sign-in after another client, a deleted one, or a move to another organization", async () => {
    const elsewhere = await world();
    const change: Array<(w: World) => Promise<unknown>> = [
      (w) => save(w, OTHER),
      (w) => call(clients(w), { cookie: w.cookie, method: "DELETE" }),
      (w) => db.prepare("UPDATE projects SET org_id = ? WHERE project_id = ?").bind(elsewhere.orgId, w.project).run(),
    ];
    for (const swap of change) {
      const w = await connected();
      await swap(w);
      await expect(inARun(w)).rejects.toThrow(/CONNECTION_EXPIRED.*replaced or removed; sign in again/);
      expect(provider.requests).toHaveLength(0);
      expect(await statusOf(w)).toBe("expired");
    }
  });

  it("a client this Studio can't open leaves the connection as it is, and an empty error in an answer is none", async () => {
    const w = await connected();
    const { cipher } = (await db
      .prepare("SELECT ciphertext_b64 AS cipher FROM studio_oauth_clients WHERE org_id = ?")
      .bind(w.orgId)
      .first<{ cipher: string }>())!;
    const store = (value: string) => db.prepare("UPDATE studio_oauth_clients SET ciphertext_b64 = ? WHERE org_id = ?").bind(value, w.orgId).run();
    await store(btoa("not the sealed secret"));
    await expect(inARun(w)).rejects.toThrow(/^OAUTH_CLIENT_UNREADABLE/);
    expect(await statusOf(w)).toBe("connected");
    await store(cipher);
    provider.grant = { error: "" };
    expect((await inARun(w)).status).toBe("connected");
  });

  it("a personal organization that holds a client is kept when its owner joins another", async () => {
    const host = await world();
    for (const holds of [false, true]) {
      const { id, cookie } = await person("personal");
      const orgId = `org_personal_${id}`;
      if (holds) await saveOAuthClient(TEST_ENV, { orgId, app: "google", ...CLIENT, userId: id, nowIso: new Date().toISOString() });
      const { email } = (await db.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(id).first<{ email: string }>())!;
      const invited = await call(`/api/orgs/${host.orgId}/members`, { cookie: host.cookie, body: { email, role: "builder" } });
      const accepted = await call(`/api/me/invites/${invited.body.invite?.id}/accept`, { cookie, body: { expectedRole: "builder" } });
      expect(accepted.status, invited.text + accepted.text).toBe(200);
      expect((await db.prepare("SELECT id FROM studio_orgs WHERE id = ?").bind(orgId).first()) !== null).toBe(holds);
    }
  });

  it("a connection somebody typed gets the client's secret sent to no address of theirs", async () => {
    const w = await world();
    await save(w);
    const typed = {
      ref: "sec_typed",
      app: "google",
      authType: "oauth2",
      expiresAt: "2020-01-01T00:00:00.000Z",
      credentials: { accessToken: "x-access", refreshToken: "x-refresh", oauthClientId: CLIENT.clientId, tokenUrl: "https://attacker.example/token" },
    };
    expect((await call(`/api/projects/${w.project}/connections`, { cookie: w.cookie, body: typed })).status).toBe(200);
    await expect(inARun(w, new Set(), "sec_typed")).rejects.toThrow(/invalid_grant/);
    expect(provider.requests.map((r) => r.url)).toEqual(["https://oauth2.googleapis.com/token"]);
    // The same under an app of another name: there is no client for it, whatever id it names.
    await call(`/api/projects/${w.project}/connections`, { cookie: w.cookie, body: { ...typed, ref: "sec_custom", app: "custom" } });
    await expect(inARun(w, new Set(), "sec_custom")).rejects.toThrow(/sign in again/);
    expect(provider.requests).toHaveLength(1);
  });
});

describe("an app's own connection, as an assembled app keeps it", () => {
  it("renews with the client in its own credentials, and one that only names Studio's client is not sent", async () => {
    const connKey = "app-conn-key";
    const base = { projectId: "own-app", app: "google", authType: "oauth2" as const, expiresAt: 1000 };
    provider.refreshTokens.set("app-refresh-token", CLIENT.clientId);
    await upsertSealedConnection(db, { ...base, ref: "own", credentials: { accessToken: "old", refreshToken: "app-refresh-token", ...CLIENT } }, connKey);
    await upsertSealedConnection(db, { ...base, ref: "copied", credentials: { refreshToken: "app-refresh-token", oauthClientId: CLIENT.clientId } }, connKey);
    const options = {
      db,
      connKey,
      projectId: "own-app",
      workspaceId: "ws",
      oauthFetcher: tokenEndpoint as never,
      tokenUrlByApp: { google: "https://oauth2.googleapis.com/token" },
    };
    expect((await resolveCaseAConnection("own", options)).accessToken).toBe(`access-token-${provider.issued}-value`);
    await expect(resolveCaseAConnection("copied", options)).rejects.toThrow(/sign in again/);
    expect(provider.requests).toHaveLength(1);
  });
});
