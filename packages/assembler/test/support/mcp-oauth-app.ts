// Story 14.10: a person's browser and an MCP client, against the assembled out/mcp-oauth app (real core-auth sessions, real
// workspaces). Used by mcp-oauth.attack.test.ts and mcp-oauth-client.test.ts.
import { env } from "cloudflare:workers";
import { expect } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { resetAndMigrate } from "./assembled-app.ts";
import type { App } from "./assembled-app.ts";

export const ORIGIN = "https://example.test";
export const RESOURCE = `${ORIGIN}/mcp`;
export const REDIRECT = "https://client.example/callback";
export const PASSWORD = "correct-horse-battery-staple-9";
export const db = env.DB as unknown as D1Like;
export const testEnv = { ...(env as unknown as Record<string, unknown>), MCP_OAUTH_SECRET: "test-only-mcp-oauth-secret-0123456789abcdef" };

const entry = import.meta.glob("../../../../out/mcp-oauth/src/index.ts") as Record<string, () => Promise<{ default: App }>>;
const app = (await Object.values(entry)[0]?.())?.default as App;
const sql = import.meta.glob("../../../../out/mcp-oauth/migrations/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

export type Json = Record<string, any>;
export const send = async (path: string, init: RequestInit = {}, vars: unknown = testEnv): Promise<Response> =>
  app.fetch(new Request(path.startsWith("http") ? path : `${ORIGIN}${path}`, { redirect: "manual", ...init }), vars);
export const run = (sql: string, ...values: unknown[]) =>
  db
    .prepare(sql)
    .bind(...values)
    .run();
export const count = async (where = "1", ...values: unknown[]) =>
  Number(
    (
      await db
        .prepare(`SELECT COUNT(*) AS n FROM mcpo_grants WHERE ${where}`)
        .bind(...values)
        .first<{ n: number }>()
    )?.n,
  );

export interface Person {
  id: string;
  email: string;
  cookie: string;
  sessionId: string;
}
const cookiesOf = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");

export async function signIn(email: string, password = PASSWORD): Promise<Person> {
  const res = await send("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({ email, password }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  const cookie = cookiesOf(res);
  const user = (await db.prepare('SELECT "id" FROM "user" WHERE "email" = ?').bind(email).first<{ id: string }>())!;
  const sessions = ((await (await send("/api/auth/sessions", { headers: { cookie } })).json()) as Json).sessions as Array<{ id: string; current: boolean }>;
  return { id: user.id, email, cookie, sessionId: sessions.find((s) => s.current)!.id };
}

export async function signUp(name: string): Promise<Person> {
  const email = `${name}@example.test`;
  const res = await send("/api/auth/signup", {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({ email, password: PASSWORD, name }),
  });
  expect(res.status, await res.clone().text()).toBeLessThan(300);
  await run('UPDATE "user" SET "emailVerified" = 1 WHERE "email" = ?', email);
  return signIn(email);
}

/** A request of a signed-in person's browser, from the app's own page. */
export const as = (who: Person, path: string, init: { method?: string; ws?: string; body?: unknown } = {}) =>
  send(path, {
    method: init.method ?? "GET",
    headers: {
      cookie: who.cookie,
      origin: ORIGIN,
      ...(init.ws ? { "x-workspace-id": init.ws } : {}),
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });

export async function workspaceOf(who: Person, name: string): Promise<string> {
  const res = await as(who, "/api/workspaces", { method: "POST", body: { name } });
  expect(res.status).toBe(201);
  return ((await res.json()) as Json).workspace.id as string;
}

export async function join(ws: string, owner: Person, who: Person, role: "member" | "admin" = "member"): Promise<void> {
  const invite = (await (await as(owner, `/api/workspaces/${ws}/invites`, { method: "POST", body: { role } })).json()) as { token: string };
  expect((await as(who, `/api/workspaces/invites/${invite.token}/accept`, { method: "POST" })).status).toBe(200);
}

/** Alice owns workspace A (and is a plain member of nothing else); Bob owns B. */
export async function freshApp(): Promise<{ alice: Person; bob: Person; wsA: string; wsB: string }> {
  await resetAndMigrate(db, sql);
  const alice = await signUp("alice");
  const bob = await signUp("bob");
  return { alice, bob, wsA: await workspaceOf(alice, "Alice's"), wsB: await workspaceOf(bob, "Bob's") };
}

export async function register(body: Json = {}): Promise<{ status: number; json: Json }> {
  const res = await send("/api/mcp-oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Test Client", redirect_uris: [REDIRECT], ...body }),
  });
  return { status: res.status, json: (await res.json()) as Json };
}
export const newClient = async (body: Json = {}) => (await register(body)).json.client_id as string;

export async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const b64 = (bytes: Uint8Array) =>
    btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  const verifier = b64(crypto.getRandomValues(new Uint8Array(32)));
  return { verifier, challenge: b64(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))) };
}

export const authorizeParams = (clientId: string, challenge: string, over: Record<string, string | undefined> = {}): URLSearchParams => {
  const all = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope: "read write",
    state: "st-1",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
    ...over,
  };
  return new URLSearchParams(Object.entries(all).filter((e): e is [string, string] => e[1] !== undefined));
};

export const openConsent = (who: Person | null, params: URLSearchParams) =>
  send(`/api/mcp-oauth/authorize?${params}`, who ? { headers: { cookie: who.cookie } } : {});

const unescape = (text: string) =>
  text
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
/** The hidden fields of the form on a page, as a browser would send them. */
export const hiddenFields = (page: string): Record<string, string> =>
  Object.fromEntries([...page.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)" ?\/?>/g)].map((m) => [unescape(m[1]!), unescape(m[2]!)]));

export const postForm = (path: string, form: Record<string, string>, headers: Record<string, string> = {}) =>
  send(path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(form).toString() });
export const answer = (who: Person, form: Record<string, string>, headers: Record<string, string> = {}) =>
  postForm("/api/mcp-oauth/authorize", form, { cookie: who.cookie, origin: ORIGIN, ...headers });

/** Opens the consent page and allows it; the answer to the form. */
export async function consent(
  who: Person,
  ws: string,
  clientId: string,
  challenge: string,
  access: "read" | "write" = "write",
  over: Record<string, string> = {},
) {
  const page = await openConsent(who, authorizeParams(clientId, challenge, over));
  const text = await page.text();
  expect(page.status, text).toBe(200);
  return answer(who, { ...hiddenFields(text), workspace: ws, access, decision: "allow" });
}

const token = async (form: Record<string, string>) => {
  const res = await postForm("/api/mcp-oauth/token", form);
  return { status: res.status, json: (await res.json()) as Json };
};
export const redeem = (code: string, clientId: string, verifier: string, over: Record<string, string> = {}) =>
  token({ grant_type: "authorization_code", code, client_id: clientId, code_verifier: verifier, redirect_uri: REDIRECT, resource: RESOURCE, ...over });
export const refresh = (refreshToken: string, clientId: string, over: Record<string, string> = {}) =>
  token({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId, ...over });

export interface Connected {
  access: string;
  refresh: string;
  clientId: string;
  id: string;
}
export async function connect(who: Person, ws: string, access: "read" | "write" = "write"): Promise<Connected> {
  const clientId = await newClient();
  const { verifier, challenge } = await pkce();
  const code = await codeFrom(await consent(who, ws, clientId, challenge, access));
  const got = await redeem(code, clientId, verifier);
  expect(got.status, JSON.stringify(got.json)).toBe(200);
  return { access: got.json.access_token, refresh: got.json.refresh_token, clientId, id: /mcpg_[0-9a-f]{32}/.exec(code)![0] };
}
/** Where the page that answers an allowed form goes on to, by itself; null for any other page. */
export async function leavesTo(res: Response): Promise<URL | null> {
  expect(res.headers.get("location")).toBeNull();
  const to = /<meta http-equiv="refresh" content="0;url=([^"]*)"/.exec(await res.clone().text())?.[1];
  return to === undefined ? null : new URL(unescape(to));
}
export async function codeFrom(res: Response): Promise<string> {
  expect(res.status, await res.clone().text()).toBe(200);
  return (await leavesTo(res))!.searchParams.get("code")!;
}
/** The audit rows of the endings nobody asked for, as [connection, reason]. */
export const recordedEndings = async (): Promise<Array<[string, string]>> => {
  const rows = await db.prepare("SELECT * FROM audit_events WHERE action = 'mcp.app_disconnected'").all<Json>();
  return (rows.results ?? []).map((row) => {
    const metadata = JSON.parse(String(row.metadata_json)) as Json;
    return [String(metadata.grantId), String(metadata.reason ?? "by the person")];
  });
};

export async function mcp(
  bearer: string | null,
  method: string,
  params: Json = {},
  origin = ORIGIN,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Json; headers: Headers }> {
  const res = await send(`${origin}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, json: (await res.json()) as Json, headers: res.headers };
}
export const callTool = (bearer: string, name: string, args: Json = {}) => mcp(bearer, "tools/call", { name, arguments: args });
/** The HTTP status /mcp answers to a harmless request with this token: 200 while the connection works. */
export const works = async (bearer: string) => (await mcp(bearer, "tools/list")).status;

/** What an authenticator app shows for this secret (RFC 6238), now or some 30-second steps ahead. */
export async function authenticatorCode(secret: string, ahead = 0): Promise<string> {
  const bits = [...secret].map((ch) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(ch).toString(2).padStart(5, "0")).join("");
  const bytes = Uint8Array.from(bits.match(/.{8}/g)!, (byte) => parseInt(byte, 2));
  const key = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const counter = new DataView(new ArrayBuffer(8));
  counter.setBigUint64(0, BigInt(Math.floor(Date.now() / 30_000) + ahead));
  const mac = new DataView(await crypto.subtle.sign("HMAC", key, counter.buffer));
  return String((mac.getUint32(mac.getUint8(19) & 15) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}
