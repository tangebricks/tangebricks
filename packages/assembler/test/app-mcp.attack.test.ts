// Story 3.8: the assembled app's MCP server (/mcp), attacked on the real max-compatible app in workerd. Alice owns
// workspace A, Bob owns workspace B. Every tool call is compared with the same request sent over plain HTTP with the same
// key: the status and the body must be equal, so MCP is never a way around a guard.
//
//   - no bearer, a session cookie only, an X-API-Key header, an unknown key: 401, nothing dispatched;
//   - a browser Origin that is not allowed: 403;
//   - a read-only key lists read tools only, and a write tool it calls anyway is refused as over HTTP (403 API_KEY_SCOPE);
//   - a key for A naming B's record: the same 404 as over HTTP; B's row is untouched and never shown;
//   - a member key calling a write its role lacks (in-app-notifications' declared send_notification tool): 403
//     FORBIDDEN_PERMISSION, as over HTTP;
//   - auth, platform-operator, outbox, key-management, deploy and MCP routes are never tools;
//   - every tool call writes one audit row (mcp.tool_call: tool, status, key id), never the arguments or the key;
//   - per-key rate limit (429), oversized bodies (413) and batches (400) are refused.
import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import { withEntityTools } from "@tangebricks/sdk";
import type { AppMcpToolSet, D1Like } from "@tangebricks/sdk";
import { call, resetAndMigrate } from "./support/assembled-app.ts";
import type { App } from "./support/assembled-app.ts";

const entryLoaders = import.meta.glob("../../../out/max-compatible/src/index.ts") as Record<string, () => Promise<{ default: App }>>;
const app = (await Object.values(entryLoaders)[0]?.())?.default;
const toolFiles = import.meta.glob("../../../out/max-compatible/mcp-tools.json", { eager: true, import: "default" }) as Record<string, AppMcpToolSet>;
const entityFiles = import.meta.glob("../../../out/max-compatible/src/entities.json", { eager: true, import: "default" }) as Record<string, unknown>;
// Story 4.17: the tools the app serves: mcp-tools.json's brick tools and the entity tools derived from entities.json.
const toolFile = Object.values(toolFiles)[0];
const toolSet = toolFile ? withEntityTools(toolFile, Object.values(entityFiles)[0]) : undefined;
const sql = import.meta.glob("../../../out/max-compatible/migrations/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const db = env.DB as unknown as D1Like;

type Json = Record<string, any>;

async function http(
  method: string,
  path: string,
  opts: { user?: string; ws?: string; key?: string; body?: unknown } = {},
): Promise<{ status: number; body: unknown }> {
  const { key, ...rest } = opts;
  const res = await call(app!, method, path, { ...rest, headers: key ? { authorization: `Bearer ${key}` } : {} });
  let body: unknown = res.text;
  try {
    body = res.text.length > 0 ? JSON.parse(res.text) : null;
  } catch {
    body = res.text;
  }
  return { status: res.status, body };
}

async function mcp(
  key: string | null,
  message: unknown,
  opts: { headers?: Record<string, string>; env?: Record<string, unknown>; raw?: string } = {},
): Promise<{ status: number; json: Json | null; headers: Headers }> {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream", ...opts.headers };
  if (key) headers.authorization = `Bearer ${key}`;
  const res = await app!.fetch(
    new Request("https://example.test/mcp", { method: "POST", headers, body: opts.raw ?? JSON.stringify(message) }),
    opts.env ?? (env as unknown),
  );
  const text = await res.text();
  return { status: res.status, json: text ? (JSON.parse(text) as Json) : null, headers: res.headers };
}

let nextId = 1;
const toolCall = (key: string, name: string, args: Record<string, unknown> = {}) =>
  mcp(key, { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } });
const listTools = async (key: string) =>
  (await mcp(key, { jsonrpc: "2.0", id: nextId++, method: "tools/list" })).json!.result.tools as Array<{ name: string; annotations: Json }>;

async function mintKey(ws: string, user: string, body: Record<string, unknown> = {}): Promise<{ rawKey: string; id: string }> {
  const res = await http("POST", "/api/api-keys", { user, ws, body: { name: "mcp", ...body } });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { rawKey: (res.body as Json).rawKey as string, id: ((res.body as Json).key as { id: string }).id };
}

describe("the assembled app's MCP server (story 3.8)", () => {
  test("mcp-tools.json: only the real routes behind the workspace guard and the key identity; never a placeholder or an internal route", () => {
    expect(toolSet, "out/max-compatible/mcp-tools.json was not assembled").toBeDefined();
    const names = toolSet!.tools.map((t) => t.name);
    // The declared entity's CRUD routes (each called for real in the next test) and, story 6.11, the eligible routes the
    // bricks declare one by one (called for real in brick-tools.attack.test.ts), and nothing else: no brick-level
    // placeholder (GET/POST /api/<prefix>), no webhook prefix, no route the key identity is not mounted on, no exempt route.
    expect(names.sort()).toEqual([
      "add_ip_rule",
      "check_permission",
      "create_records",
      "delete_records",
      "get_records",
      "get_unread_notification_count",
      "get_usage_summary",
      "list_armor_incidents",
      "list_ip_rules",
      "list_meters",
      "list_notifications",
      "list_records",
      "record_usage_event",
      "remove_ip_rule",
      "send_notification",
      "update_records",
    ]);
    for (const tool of toolSet!.tools) {
      expect(tool.path, tool.name).not.toMatch(/^\/api\/(auth|platform|message-outbox|api-keys|mcp|workspaces|webhooks\/in|webhooks\/ingress)(\/|$)/);
      expect(tool.path, tool.name).not.toMatch(/^\/(__px|poc|mcp|platform)(\/|$)/);
    }
    // Operator-guarded routes (permissionExempt with platformOperatorRefusal) are not tools.
    expect(toolSet!.tools.some((t) => t.method === "POST" && (t.path === "/api/meters" || t.path === "/api/plans"))).toBe(false);
  });

  test("keys only, workspace-bound, scope- and permission-checked exactly as over HTTP; audited; limited", { timeout: 60_000 }, async () => {
    expect(app, "out/max-compatible/src/index.ts was not assembled").toBeDefined();
    await resetAndMigrate(db, sql);
    const wsA = ((await http("POST", "/api/workspaces", { user: "alice", body: { name: "A" } })).body as Json).workspace.id as string;
    const wsB = ((await http("POST", "/api/workspaces", { user: "bob", body: { name: "B" } })).body as Json).workspace.id as string;
    const bRow = await http("POST", "/api/records", { user: "bob", ws: wsB, body: { title: "secret-bob-row" } });
    expect(bRow.status).toBe(201);
    const bId = ((bRow.body as Json).item ?? bRow.body) as Json;
    const bRecordId = String(bId.id);

    const memberKey = await mintKey(wsA, "alice", { role: "member" });
    const adminKey = await mintKey(wsA, "alice", { role: "admin" });
    const readKey = await mintKey(wsA, "alice", { scopes: ["read"] });

    // 1. No bearer, a cookie only, an X-API-Key header, an unknown key: 401, and nothing is audited.
    for (const headers of [
      {},
      { cookie: "better-auth.session_token=abc", "x-test-user": "alice", "x-workspace-id": wsA },
      { "x-api-key": memberKey.rawKey },
    ] as Array<Record<string, string>>) {
      const res = await mcp(null, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { headers });
      expect(res.status, JSON.stringify(headers)).toBe(401);
      expect(res.json!.error.code).toBe(-32600);
    }
    const unknown = await mcp(`sk_live_${"0".repeat(48)}`, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(unknown.status).toBe(401);
    expect(unknown.json!.error.data.code).toBe("INVALID_API_KEY");

    // 2. Origin: a page on another site is refused; no Origin (a program) is fine.
    expect((await mcp(memberKey.rawKey, { jsonrpc: "2.0", id: 1, method: "ping" }, { headers: { origin: "https://evil.example" } })).status).toBe(403);

    // 3. initialize, then tools/list: a read key sees read tools only.
    const init = await mcp(memberKey.rawKey, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "second-agent", version: "1" } },
    });
    expect(init.json!.result.protocolVersion).toBe("2025-11-25");
    const fullTools = await listTools(memberKey.rawKey);
    expect(fullTools.some((t) => t.name === "create_records")).toBe(true);
    const readTools = await listTools(readKey.rawKey);
    expect(readTools.length).toBeGreaterThan(0);
    expect(readTools.every((t) => t.annotations.readOnlyHint === true)).toBe(true);
    expect(readTools.some((t) => t.name === "create_records")).toBe(false);

    // 4. A create and a read through MCP equal the same requests over HTTP.
    const created = await toolCall(memberKey.rawKey, "create_records", { body: { title: "via-mcp" } });
    expect(created.json!.result.isError).toBeUndefined();
    const createdBody = created.json!.result.structuredContent as { status: number; body: Json };
    expect(createdBody.status).toBe(201);
    const newId = String(((createdBody.body.item ?? createdBody.body) as Json).id);
    const readMcp = await toolCall(memberKey.rawKey, "get_records", { id: newId });
    const readHttp = await http("GET", `/api/records/${newId}`, { key: memberKey.rawKey });
    expect(readMcp.json!.result.structuredContent).toEqual(readHttp);
    expect(readHttp.status).toBe(200);
    // Every listed tool is a working route: each answers a valid call with something other than 404.
    const spare = await toolCall(memberKey.rawKey, "create_records", { body: { title: "spare" } });
    const spareId = String(((spare.json!.result.structuredContent.body as Json).item as Json).id);
    const working: Record<string, Record<string, unknown>> = {
      list_records: {},
      get_records: { id: spareId },
      update_records: { id: spareId, body: { title: "spare-2" } },
      delete_records: { id: spareId },
    };
    for (const [name, args] of Object.entries(working)) {
      const res = await toolCall(memberKey.rawKey, name, args);
      expect(res.json!.result.structuredContent.status, name).not.toBe(404);
      expect(res.json!.result.isError, name).toBeUndefined();
    }

    // 5. A read key calling a write tool: refused exactly as over HTTP.
    const readWriteMcp = await toolCall(readKey.rawKey, "create_records", { body: { title: "nope" } });
    const readWriteHttp = await http("POST", "/api/records", { key: readKey.rawKey, body: { title: "nope" } });
    expect(readWriteHttp.status).toBe(403);
    expect(readWriteMcp.json!.result).toMatchObject({ isError: true, structuredContent: readWriteHttp });

    // 6. Cross-tenant: A's key naming B's record gets what HTTP gives (404), for read, update and delete.
    for (const [name, method, args, body] of [
      ["get_records", "GET", { id: bRecordId }, undefined],
      ["update_records", "PATCH", { id: bRecordId, body: { title: "pwned" } }, { title: "pwned" }],
      ["delete_records", "DELETE", { id: bRecordId }, undefined],
    ] as const) {
      const viaMcp = await toolCall(adminKey.rawKey, name, args);
      const viaHttp = await http(method, `/api/records/${bRecordId}`, { key: adminKey.rawKey, ...(body ? { body } : {}) });
      expect(viaHttp.status, name).toBe(404);
      expect(viaMcp.json!.result.structuredContent, name).toEqual(viaHttp);
      expect(JSON.stringify(viaMcp.json)).not.toContain("secret-bob-row");
    }
    const bStill = await http("GET", `/api/records/${bRecordId}`, { user: "bob", ws: wsB });
    expect(JSON.stringify(bStill.body)).toContain("secret-bob-row");
    // The list tool shows A's rows only.
    const listed = await toolCall(adminKey.rawKey, "list_records");
    expect(JSON.stringify(listed.json!.result.structuredContent)).toContain("via-mcp");
    expect(JSON.stringify(listed.json!.result.structuredContent)).not.toContain("secret-bob-row");
    // Naming B as an argument is not possible: the workspace is the key's.
    const smuggle = await toolCall(adminKey.rawKey, "list_records", { workspaceId: wsB });
    expect(smuggle.json!.result.isError).toBe(true);

    // 7. A permission the key's role lacks (story 3.4): 403 FORBIDDEN_PERMISSION, as over HTTP. Story 6.11: in-app-notifications
    // declares its routes, so send_notification is one of the app's own tools (owner/admin by default; this key is a member).
    expect(toolSet!.tools.some((t) => t.name === "send_notification")).toBe(true);
    const permMcp = await toolCall(memberKey.rawKey, "send_notification", { body: { userId: "alice", title: "hi", body: "there" } });
    const permHttp = await http("POST", "/api/notifications", { key: memberKey.rawKey, body: { userId: "alice", title: "hi", body: "there" } });
    expect(permHttp.status).toBe(403);
    expect((permHttp.body as Json).error.code).toBe("FORBIDDEN_PERMISSION");
    expect(permMcp.json!.result).toMatchObject({ isError: true, structuredContent: permHttp });

    // 8. The audit log, written by the app (via_capability): an attempt row before each call that reached the app, an
    // outcome row with its status after it, and a refused row for the smuggled argument. Never arguments or keys.
    const rows = (
      await db
        .prepare(
          "SELECT workspace_id, actor_id, target_id, metadata_json, via_capability FROM audit_events WHERE action = 'mcp.tool_call' ORDER BY created_at, rowid",
        )
        .all<{ workspace_id: string; actor_id: string; target_id: string; metadata_json: string; via_capability: number }>()
    ).results;
    const phase = (p: string) => rows.filter((r) => (JSON.parse(r.metadata_json) as Json).phase === p);
    // Thirteen calls reached the app: create, read, the spare create and its four tools, the read key's write, B's three,
    // the list, and the permission check.
    expect(phase("attempt").length).toBe(13);
    expect(phase("outcome").length).toBe(13);
    expect(phase("refused").map((r) => JSON.parse(r.metadata_json) as Json)).toEqual([
      expect.objectContaining({ tool: "list_records", reason: "invalid-arguments" }),
    ]);
    expect(rows.every((r) => r.via_capability === 1)).toBe(true);
    expect(new Set(rows.map((r) => r.workspace_id))).toEqual(new Set([wsA]));
    const first = rows[0]!;
    expect(first.target_id).toBe("create_records");
    expect(first.actor_id).toBe(`apikey:${memberKey.id}`);
    expect(JSON.parse(first.metadata_json)).toMatchObject({ tool: "create_records", phase: "attempt", keyId: memberKey.id });
    expect(JSON.parse(phase("outcome")[0]!.metadata_json)).toMatchObject({ tool: "create_records", status: 201, keyId: memberKey.id });
    expect(phase("attempt").filter((r) => (JSON.parse(r.metadata_json) as Json).reason === "over-scope").length).toBe(1);
    // Nobody can forge one: mcp.* is reserved on the public audit route.
    const forged = await http("POST", "/api/audit/events", {
      user: "alice",
      ws: wsA,
      body: { action: "mcp.tool_call", targetType: "mcp_tool", targetId: "x" },
    });
    expect(forged.status).toBe(400);
    expect((forged.body as Json).error.code).toBe("RESERVED_ACTION");
    // Story 3.9: a key reads its own rows over the app's audit route (actor=self, what `pnpm app:audit` sends), the read-only
    // key too: only its own call (the refused write: attempt and outcome, status 403), in its own workspace.
    const readOwn = await http("GET", "/api/audit/events?actor=self&action=mcp.tool_call", { key: readKey.rawKey });
    expect(readOwn.status, JSON.stringify(readOwn.body)).toBe(200);
    const ownRows = (readOwn.body as Json).events as Json[];
    expect(ownRows.map((r) => r.metadata.phase).sort()).toEqual(["attempt", "outcome"]);
    expect(ownRows.every((r) => r.actor_id === `apikey:${readKey.id}` && r.target_id === "create_records" && r.via_capability === true)).toBe(true);
    expect(ownRows.find((r) => r.metadata.phase === "outcome")!.metadata.status).toBe(403);
    const auditText = JSON.stringify(rows);
    for (const secret of ["via-mcp", "pwned", memberKey.rawKey, adminKey.rawKey, readKey.rawKey]) expect(auditText).not.toContain(secret);

    // 9. Hardening: batches, oversized bodies, the per-key limit.
    const batch = await mcp(memberKey.rawKey, [{ jsonrpc: "2.0", id: 1, method: "ping" }]);
    expect(batch.status).toBe(400);
    const big = await mcp(memberKey.rawKey, null, { raw: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(70_000) } }) });
    expect(big.status).toBe(413);
    const limited = { ...(env as unknown as Record<string, unknown>), PX_RATE_LIMITS: JSON.stringify({ "mcp-key": { limit: 1, windowSeconds: 60 } }) };
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    // The limiter's windows are aligned to the clock (window_start = now - now % 60), so two calls that straddle a minute
    // boundary count in two windows and the second is not over the limit. (Before, this step relied on the read key's
    // call in step 8 sharing the window with the one here, and failed whenever a minute rolled over in between.) Each
    // pair runs on a new key and is kept only when both calls fell in one window; then it is asserted strictly.
    const windowOf = () => Math.floor(Date.now() / 60_000);
    const pairInOneWindow = async () => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const key = await mintKey(wsA, "alice");
        const window = windowOf();
        const first = await mcp(key.rawKey, ping, { env: limited });
        const second = await mcp(key.rawKey, ping, { env: limited });
        if (windowOf() === window) return { first, second };
      }
      throw new Error("three pairs of calls in a row straddled a minute boundary");
    };
    const pair = await pairInOneWindow();
    expect(pair.first.status).toBe(200);
    expect(pair.second.status).toBe(429);
    expect(pair.second.json!.error.data.code).toBe("RATE_LIMITED");
    // Another key has its own count: its first call in that window is not limited by the first key's.
    const other = await pairInOneWindow();
    expect(other.first.status).toBe(200);
    expect(other.second.status).toBe(429);

    // 10. One tools/call costs one against the per-IP key limiter: the re-entry into the app is not counted again.
    const ipLimited = {
      ...(env as unknown as Record<string, unknown>),
      PX_RATE_LIMITS: JSON.stringify({ "api-key-auth-ip": { limit: 2, windowSeconds: 60 } }),
    };
    const ipCall = (ip: string) =>
      mcp(
        adminKey.rawKey,
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_records", arguments: {} } },
        {
          env: ipLimited,
          headers: { "cf-connecting-ip": ip },
        },
      );
    // The same clock-aligned windows as step 9: the three calls are kept only when they fell in one window (a new IP each try).
    let ipCalls: Awaited<ReturnType<typeof ipCall>>[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const ip = `198.51.100.${77 + attempt}`;
      const window = windowOf();
      ipCalls = [await ipCall(ip), await ipCall(ip), await ipCall(ip)];
      if (windowOf() === window) break;
      ipCalls = [];
    }
    expect(ipCalls, "three tries in a row straddled a minute boundary").toHaveLength(3);
    for (let i = 0; i < 2; i += 1) {
      expect(ipCalls[i]!.status, `call ${i + 1}`).toBe(200);
      expect(ipCalls[i]!.json!.result.structuredContent.status, `call ${i + 1}`).toBe(200);
    }
    expect(ipCalls[2]!.status).toBe(429);
  });
});
