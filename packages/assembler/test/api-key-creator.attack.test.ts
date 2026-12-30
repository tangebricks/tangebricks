// Story 14.32: an API key gives no more access than its creator has now, on the assembled max-compatible app in workerd, over
// HTTP and over /mcp: it follows the workspace's two-factor rule and ends with the membership it was made in. The app's stub
// identity cannot set the rule (core-auth's sessions can: bricks/core-auth/test/two-factor-api-keys.test.ts), so SQL does here.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, test } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { call, resetAndMigrate } from "./support/assembled-app.ts";
import type { App } from "./support/assembled-app.ts";

const entryLoaders = import.meta.glob("../../../out/max-compatible/src/index.ts") as Record<string, () => Promise<{ default: App }>>;
const app = (await Object.values(entryLoaders)[0]?.())?.default;
const sql = import.meta.glob("../../../out/max-compatible/migrations/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const entryText = import.meta.glob("../../../out/max-compatible/src/index.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const db = env.DB as unknown as D1Like;
const REFUSED = "API_KEY_CREATOR_TWO_FACTOR_REQUIRED";
let ws: string;

async function api(method: string, path: string, opts: { user?: string; ws?: string; key?: string; body?: unknown } = {}) {
  const { key, ...rest } = opts;
  const res = await call(app!, method, path, { ...rest, headers: key ? { authorization: `Bearer ${key}` } : {} });
  return { status: res.status, json: JSON.parse(res.text) as Record<string, any> };
}
const code = (r: { status: number; json: Record<string, any> }) => `${r.status} ${r.json.error?.data?.code ?? r.json.error?.code ?? r.json.code ?? ""}`.trim();
const overHttp = async (key: string) => code(await api("GET", "/api/records", { key }));
const overMcp = async (key: string) => {
  const res = await app!.fetch(
    new Request("https://example.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
    env,
  );
  return code({ status: res.status, json: (await res.json()) as Record<string, any> });
};
const both = async (key: string) => [await overHttp(key), await overMcp(key)];
const WORKS = ["200", "200"];

async function mint(user: string, body: object = {}) {
  const res = await api("POST", "/api/api-keys", { user, ws, body: { name: `${user}'s key`, ...body } });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.rawKey as string;
}
async function join(user: string, role: string) {
  const invite = await api("POST", `/api/workspaces/${ws}/invites`, { user: "alice", body: { role } });
  expect((await api("POST", `/api/workspaces/invites/${invite.json.token}/accept`, { user })).status).toBe(200);
}
const setRule = (rule: string) => db.prepare("UPDATE mw_workspaces SET two_factor_rule = ? WHERE id = ?").bind(rule, ws).run();
async function enrol(user: string) {
  await db
    .prepare(`INSERT INTO "user" ("id","name","email","emailVerified","createdAt","updatedAt") VALUES (?1,?1,?1||'@example.test',1,'2026-01-01','2026-01-01')`)
    .bind(user)
    .run();
  await db.prepare(`INSERT INTO "two_factor" ("userId","secret","enabledAt","createdAt") VALUES (?,'sealed','2026-01-01','2026-01-01')`).bind(user).run();
}

beforeEach(async () => {
  expect(app, "out/max-compatible/src/index.ts was not assembled").toBeDefined();
  await resetAndMigrate(db, sql);
  ws = (await api("POST", "/api/workspaces", { user: "alice", body: { name: "Acme" } })).json.workspace.id;
  await join("adam", "admin");
});

describe("the workspace's two-factor rule holds for keys", () => {
  test("the app wires the workspace routes to the keys a new rule would stop", () => {
    expect(Object.values(entryText)[0]).toMatch(/createWorkspaceRoutes\(\{[^)]*twoFactorRuleImpact: apiKeyRuleImpact/);
  });

  test("a key is refused while its creator does not meet the rule, and works again once they do", async () => {
    const key = await mint("adam");
    expect(await both(key)).toEqual(WORKS);
    for (const rule of ["admins", "everyone"]) {
      await setRule(rule);
      expect(await both(key), rule).toEqual([`403 ${REFUSED}`, `403 ${REFUSED}`]);
    }
    await enrol("adam");
    expect(await both(key)).toEqual(WORKS);
    await db.prepare(`UPDATE "two_factor" SET "enabledAt" = NULL`).run(); // set up but not confirmed
    expect(await overHttp(key)).toBe(`403 ${REFUSED}`);
    await setRule("off");
    expect(await both(key)).toEqual(WORKS);
  });

  test("the creator's role decides, as for people: `admins` does not cover one who is now a member", async () => {
    const key = await mint("adam");
    await setRule("admins");
    await db.prepare("UPDATE mw_members SET role = 'member' WHERE user_id = 'adam'").run();
    expect(await both(key)).toEqual(WORKS);
    await setRule("everyone");
    expect(await overHttp(key)).toBe(`403 ${REFUSED}`);
  });

  test("only a key that would work otherwise learns the reason", async () => {
    const [revoked, expired, orphan] = [await mint("adam"), await mint("adam"), await mint("adam", { role: "admin" })];
    await db.prepare("UPDATE key_api_keys SET revoked = 1 WHERE key_prefix = ?").bind(revoked.slice(0, 16)).run();
    await db.prepare("UPDATE key_api_keys SET expires_at = '2026-01-01' WHERE key_prefix = ?").bind(expired.slice(0, 16)).run();
    await db.prepare("UPDATE mw_members SET role = 'member' WHERE user_id = 'adam'").run();
    await setRule("everyone");
    for (const key of [revoked, expired, orphan, `sk_live_${"0".repeat(48)}`]) expect(await both(key)).toEqual(["401 INVALID_API_KEY", "401 INVALID_API_KEY"]);
  });
});

describe("a key ends with its creator's membership", () => {
  const ways: [string, () => Promise<unknown>][] = [
    ["removed by an owner", () => api("DELETE", `/api/workspaces/${ws}/members/adam`, { user: "alice" })],
    ["left", () => api("DELETE", `/api/workspaces/${ws}/members/adam`, { user: "adam" })],
    ["removed directly in the database", () => db.prepare("DELETE FROM mw_members WHERE user_id = 'adam'").run()],
  ];
  test.each(ways)("%s: the key stays ended after joining again; a new key works", async (_how, end) => {
    const [admin, member] = [await mint("adam", { role: "admin" }), await mint("adam")];
    expect(await both(member)).toEqual(WORKS);
    await end();
    for (const key of [admin, member]) expect(await both(key)).toEqual(["401 INVALID_API_KEY", "401 INVALID_API_KEY"]);
    await join("adam", "admin");
    for (const key of [admin, member]) expect(await both(key)).toEqual(["401 INVALID_API_KEY", "401 INVALID_API_KEY"]);
    expect(await both(await mint("adam", { role: "admin" }))).toEqual(WORKS);
  });

  test("deleting the workspace removes its keys", async () => {
    const key = await mint("adam");
    expect((await api("DELETE", `/api/workspaces/${ws}`, { user: "alice" })).status).toBe(200);
    expect(await both(key)).toEqual(["401 INVALID_API_KEY", "401 INVALID_API_KEY"]);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM key_api_keys").first<{ n: number }>()).toEqual({ n: 0 });
  });

  test("a role lowered and raised again is one membership: the key stops, then works again", async () => {
    const key = await mint("adam", { role: "admin" });
    await api("PATCH", `/api/workspaces/${ws}/members/adam`, { user: "alice", body: { role: "member" } });
    expect(await overHttp(key)).toBe("401 INVALID_API_KEY");
    await api("PATCH", `/api/workspaces/${ws}/members/adam`, { user: "alice", body: { role: "admin" } });
    expect(await both(key)).toEqual(WORKS);
  });
});
