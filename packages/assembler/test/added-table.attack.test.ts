// Story 4.17: a table added to a generated app's src/entities.json only (no blueprint names it, mcp-tools.json does not
// list it) is an MCP tool once the app starts, and its routes are guarded like every other entity's. The app is the
// max-compatible app assembled as out/added-table/, with `added_notes` appended to its entities.json by the global setup.
// In workerd: Alice owns workspace A, Bob owns workspace B.
//   - tools/list over /mcp with Alice's key lists the added table's five tools;
//   - create_added_notes with that key makes a row in workspace A, seen by A over HTTP and never by B;
//   - with no credential the added table's route is refused, as every guarded entity route is.
import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import { entityDdl, parseEntities } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { call, resetAndMigrate } from "./support/assembled-app.ts";
import type { App } from "./support/assembled-app.ts";

const entryLoaders = import.meta.glob("../../../out/added-table/src/index.ts") as Record<string, () => Promise<{ default: App }>>;
const app = (await Object.values(entryLoaders)[0]?.())?.default;
const sql = import.meta.glob("../../../out/added-table/migrations/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const toolFiles = import.meta.glob("../../../out/added-table/mcp-tools.json", { eager: true, import: "default" }) as Record<
  string,
  { tools: Array<{ name: string }> }
>;
const entityFiles = import.meta.glob("../../../out/added-table/src/entities.json", { eager: true, import: "default" }) as Record<string, unknown>;
const db = env.DB as unknown as D1Like;

type Json = Record<string, any>;
const ADDED = "added_notes";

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

describe("a table added to entities.json after assembly (story 4.17)", () => {
  test("is listed over /mcp with an API key, and its create tool writes in the key's workspace only", { timeout: 60_000 }, async () => {
    expect(app, "out/added-table/src/index.ts was not assembled").toBeDefined();
    // The table is in entities.json only: not in mcp-tools.json, and no migration of the app creates it.
    expect(Object.values(toolFiles)[0]!.tools.some((t) => t.name.endsWith(ADDED))).toBe(false);
    expect(Object.keys(sql).some((f) => f.includes(ADDED))).toBe(false);
    const parsed = parseEntities(Object.values(entityFiles)[0]);
    if (!parsed.ok) throw new Error(parsed.errors.join("; "));
    const added = parsed.entities.find((e) => e.name === ADDED)!;
    expect(added).toBeDefined();

    // Its table, as its own migration would make it (writing that migration is the add-entity command's job).
    await resetAndMigrate(db, { ...sql, [`zz_${ADDED}.sql`]: entityDdl(added) });
    const wsA = (await http("POST", "/api/workspaces", { user: "alice", body: { name: "A" } })).body.workspace.id as string;
    const wsB = (await http("POST", "/api/workspaces", { user: "bob", body: { name: "B" } })).body.workspace.id as string;
    const minted = await http("POST", "/api/api-keys", { user: "alice", ws: wsA, body: { name: "agent", role: "member" } });
    expect(minted.status, JSON.stringify(minted.body)).toBe(201);
    const key = minted.body.rawKey as string;

    // The route is guarded like the others: no credential, no access.
    expect((await http("GET", `/api/${ADDED}`)).status).toBe(401);

    const init = await mcp(key, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "added-table-agent", version: "1" } });
    expect(init.result.protocolVersion).toBe("2025-11-25");
    const names = ((await mcp(key, "tools/list")).result.tools as Array<{ name: string }>).map((t) => t.name);
    for (const verb of ["list", "create", "get", "update", "delete"]) expect(names, verb).toContain(`${verb}_${ADDED}`);
    // The declared entity's tools are still there.
    expect(names).toContain("create_records");

    const created = await mcp(key, "tools/call", { name: `create_${ADDED}`, arguments: { body: { body: "via-mcp" } } });
    expect(created.result.isError, JSON.stringify(created.result)).toBeUndefined();
    const answer = created.result.structuredContent as { status: number; body: Json };
    expect(answer.status).toBe(201);
    const item = answer.body.item as Json;
    expect(typeof item.id).toBe("string");

    // The row is in the key's workspace: A sees it over HTTP; B does not, by list or by id.
    const inA = await http("GET", `/api/${ADDED}`, { user: "alice", ws: wsA });
    expect(inA.status).toBe(200);
    expect((inA.body.items as Json[]).map((r) => r.id)).toEqual([item.id]);
    const inB = await http("GET", `/api/${ADDED}`, { user: "bob", ws: wsB });
    expect(inB.status).toBe(200);
    expect(inB.body.items).toEqual([]);
    expect((await http("GET", `/api/${ADDED}/${String(item.id)}`, { user: "bob", ws: wsB })).status).toBe(404);
  });
});
