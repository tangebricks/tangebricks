// Story 4.18: a table added by `npm run add-entity` (the command itself, run by the global setup on the max-compatible
// app assembled as out/add-entity/; test/support/add-entity-project.ts) is a working, guarded table. In workerd:
//   - its migration is registered: /readyz waits for it (503, pending, naming it) until it ran with the sha256 the entry
//     lists, then answers 200;
//   - it is in openapi.json (served at /openapi.json) and in tools/list over /mcp;
//   - a row Alice makes in workspace A (over /mcp with her API key) is never readable from Bob's workspace B;
//   - with no credential its routes are refused.
import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { call, resetAndMigrate } from "./support/assembled-app.ts";
import type { App } from "./support/assembled-app.ts";

const entryLoaders = import.meta.glob("../../../out/add-entity/src/index.ts") as Record<string, () => Promise<{ default: App }>>;
const app = (await Object.values(entryLoaders)[0]?.())?.default;
const sql = import.meta.glob("../../../out/add-entity/migrations/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const db = env.DB as unknown as D1Like;

type Json = Record<string, any>;
const TABLE = "field_notes";

async function http(method: string, path: string, opts: { user?: string; ws?: string; key?: string; body?: unknown } = {}) {
  const { key, ...rest } = opts;
  const res = await call(app!, method, path, { ...rest, headers: key ? { authorization: `Bearer ${key}` } : {} });
  return { status: res.status, body: (res.text ? JSON.parse(res.text) : null) as Json };
}

let nextId = 1;
async function mcp(key: string, method: string, params?: unknown): Promise<Json> {
  const res = await app!.fetch(
    new Request("https://example.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, ...(params ? { params } : {}) }),
    }),
    env as unknown,
  );
  expect(res.status, method).toBe(200);
  return (await res.json()) as Json;
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Records migrations as a Tangebricks deploy does (name and sha256), the table the readiness check reads. */
async function record(files: Array<[string, string]>): Promise<void> {
  await db.prepare("CREATE TABLE IF NOT EXISTS _projectx_migrations (name TEXT PRIMARY KEY, sha256 TEXT)").run();
  for (const [path, text] of files)
    await db
      .prepare("INSERT OR REPLACE INTO _projectx_migrations (name, sha256) VALUES (?, ?)")
      .bind(path.split("/").pop()!, await sha256(text))
      .run();
}

describe("a table added by npm run add-entity (story 4.18)", () => {
  test("its migration is registered, and the table is described, listed to agents, workspace-bound and guarded", { timeout: 60_000 }, async () => {
    expect(app, "out/add-entity/src/index.ts was not assembled").toBeDefined();
    const added = Object.entries(sql).filter(([path]) => path.endsWith(`_entity__${TABLE}.sql`));
    expect(
      added.map(([p]) => p.split("/").pop()),
      "the command wrote one migration",
    ).toHaveLength(1);
    const others = Object.entries(sql).filter(([path]) => !path.endsWith(`_entity__${TABLE}.sql`));
    const addedName = added[0]![0].split("/").pop()!;
    // The next number after every migration the app had.
    const highest = Math.max(...others.map(([p]) => Number(p.split("/").pop()!.slice(0, 4))));
    expect(Number(addedName.slice(0, 4))).toBe(highest + 1);

    // Everything ran but the added table: the readiness check names it as pending.
    await resetAndMigrate(db, Object.fromEntries(others));
    await record(others);
    const pending = await http("GET", "/readyz");
    expect(pending.status).toBe(503);
    expect(pending.body.checks.migrations).toBe(`pending: ${addedName}`);
    // Run with different SQL than the file: mismatched (the entry holds the file's sha256).
    await record([[addedName, `${added[0]![1]}-- edited\n`]]);
    expect((await http("GET", "/readyz")).body.checks.migrations).toBe(`mismatched: ${addedName}`);
    // Applied as written: the migrations check passes. (The max-compatible app also needs bindings this test pool does
    // not give it, so /readyz itself stays 503 here; create:check gets 200 from `npm run dev` in a created app.)
    await resetAndMigrate(db, sql);
    await record(Object.entries(sql));
    const ready = await http("GET", "/readyz");
    expect(ready.body.checks, JSON.stringify(ready.body)).toMatchObject({ d1: "ok", migrations: "ok" });

    // Described in openapi.json, as the app serves it.
    const spec = (await http("GET", "/openapi.json")).body;
    expect(spec.paths[`/api/${TABLE}`].post.operationId).toBe(`create_${TABLE}`);
    expect(spec.paths[`/api/${TABLE}/{id}`].get.operationId).toBe(`get_${TABLE}`);
    expect(spec.components.schemas.FieldNotesCreate.required).toEqual(["title"]);

    const wsA = (await http("POST", "/api/workspaces", { user: "alice", body: { name: "A" } })).body.workspace.id as string;
    const wsB = (await http("POST", "/api/workspaces", { user: "bob", body: { name: "B" } })).body.workspace.id as string;
    const minted = await http("POST", "/api/api-keys", { user: "alice", ws: wsA, body: { name: "agent", role: "member" } });
    expect(minted.status, JSON.stringify(minted.body)).toBe(201);
    const key = minted.body.rawKey as string;

    // No credential: refused, on the collection and on an item.
    expect((await http("GET", `/api/${TABLE}`)).status).toBe(401);
    expect((await http("POST", `/api/${TABLE}`, { body: { title: "anonymous" } })).status).toBe(401);

    // Listed to an agent with a key, and its create tool writes in the key's workspace.
    await mcp(key, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "add-entity-agent", version: "1" } });
    const names = ((await mcp(key, "tools/list")).result.tools as Array<{ name: string }>).map((t) => t.name);
    for (const verb of ["list", "create", "get", "update", "delete"]) expect(names, verb).toContain(`${verb}_${TABLE}`);
    const created = await mcp(key, "tools/call", { name: `create_${TABLE}`, arguments: { body: { title: "from A", done: true } } });
    expect(created.result.isError, JSON.stringify(created.result)).toBeUndefined();
    const item = (created.result.structuredContent as { status: number; body: Json }).body.item as Json;
    expect(typeof item.id).toBe("string");

    // A sees it; B never does, by list or by id.
    const inA = await http("GET", `/api/${TABLE}`, { user: "alice", ws: wsA });
    expect((inA.body.items as Json[]).map((r) => r.id)).toEqual([item.id]);
    expect((await http("GET", `/api/${TABLE}`, { user: "bob", ws: wsB })).body.items).toEqual([]);
    expect((await http("GET", `/api/${TABLE}/${String(item.id)}`, { user: "bob", ws: wsB })).status).toBe(404);
    // Bob naming A's workspace is refused: he is not a member.
    expect((await http("GET", `/api/${TABLE}`, { user: "bob", ws: wsA })).status).toBe(403);
  });
});
