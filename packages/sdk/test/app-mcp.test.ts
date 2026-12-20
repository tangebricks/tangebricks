// Story 3.8: the app MCP handler on its own, in workerd with a real local D1 for the per-key limiter. The app it
// dispatches to is a small Hono app that echoes what it was sent, so the tests see exactly which request a tool call
// becomes; the assembled-app attack suite (packages/assembler/test/app-mcp.attack.test.ts) runs it against real bricks.
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, test } from "vitest";
import {
  APP_MCP_AUDIT_ACTION,
  APP_MCP_LEGACY_VERSIONS,
  APP_MCP_MAX_BODY_BYTES,
  APP_MCP_SUPPORTED_VERSIONS,
  PX_RATE_LIMITS_DDL,
  applyMigration,
  buildToolRequest,
  createAppMcpHandler,
  decodeMcpHeaderValue,
  isAppMcpSubrequest,
  requestIds,
} from "../src/index.ts";
import type { AppMcpAuthenticator, AppMcpTool, D1Like } from "../src/index.ts";

const db = env.DB as unknown as D1Like;

const TOOLS: AppMcpTool[] = [
  {
    name: "list_things",
    description: "List things",
    method: "GET",
    path: "/api/things",
    pathParams: [],
    queryParams: ["q"],
    body: "none",
    readOnly: true,
    inputSchema: { type: "object", properties: { q: { type: "string" } }, additionalProperties: false },
  },
  {
    name: "create_things",
    description: "Create a thing",
    method: "POST",
    path: "/api/things",
    pathParams: [],
    queryParams: [],
    body: "required",
    readOnly: false,
    inputSchema: { type: "object", properties: { body: { type: "object" } }, required: ["body"], additionalProperties: false },
  },
  {
    name: "get_things",
    description: "Get a thing",
    method: "GET",
    path: "/api/things/{id}",
    pathParams: ["id"],
    queryParams: [],
    body: "none",
    readOnly: true,
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
  },
  {
    name: "get_thing_part",
    description: "Get one part of a thing",
    method: "GET",
    path: "/api/things/{id}/parts/{part}",
    pathParams: ["id", "part"],
    queryParams: [],
    body: "none",
    readOnly: true,
    inputSchema: { type: "object", properties: { id: { type: "string" }, part: { type: "string" } }, required: ["id", "part"], additionalProperties: false },
  },
  {
    name: "big_answer",
    description: "A route that answers more than the result cap, streamed",
    method: "GET",
    path: "/api/big",
    pathParams: [],
    queryParams: [],
    body: "none",
    readOnly: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "create_things_once",
    description: "Create a thing once per Idempotency-Key (story 6.11)",
    method: "POST",
    path: "/api/things",
    pathParams: [],
    queryParams: [],
    body: "required",
    readOnly: false,
    idempotencyKey: "optional",
    inputSchema: {
      type: "object",
      properties: { body: { type: "object" }, idempotencyKey: { type: "string", minLength: 1, maxLength: 200 } },
      required: ["body"],
      additionalProperties: false,
    },
  },
];

const KEYS: Record<string, { keyId: string; workspaceId: string; read: boolean }> = {
  sk_live_full: { keyId: "key_full", workspaceId: "ws_a", read: false },
  sk_live_read: { keyId: "key_read", workspaceId: "ws_a", read: true },
};

const authenticate: AppMcpAuthenticator = async (token) => {
  const k = KEYS[token];
  if (!k) return { ok: false, status: 401, code: "INVALID_API_KEY", message: "Invalid, expired, or revoked API key" };
  return {
    ok: true,
    caller: { keyId: k.keyId, workspaceId: k.workspaceId, actorId: `apikey:${k.keyId}`, allowsMethod: (m) => !k.read || m === "GET" },
  };
};

function world(options: { auditFails?: boolean; requestIds?: boolean } = {}) {
  const audited: Array<{ workspaceId: string; entry: Record<string, any> }> = [];
  const seen: Array<{ method: string; url: string; headers: Record<string, string>; body: string; marked: boolean }> = [];
  const inner = new Hono();
  inner.get("/api/big", () => {
    // More than 1 MiB, streamed in chunks with no Content-Length.
    let sent = 0;
    const chunk = new Uint8Array(64 * 1024).fill(120);
    return new Response(
      new ReadableStream({
        pull(controller) {
          if (sent >= 2 * 1024 * 1024) return controller.close();
          sent += chunk.byteLength;
          controller.enqueue(chunk);
        },
      }),
      { status: 200 },
    );
  });
  inner.all("*", async (c) => {
    const headers = Object.fromEntries(c.req.raw.headers.entries());
    const body = await c.req.text();
    seen.push({ method: c.req.method, url: c.req.url, headers, body, marked: isAppMcpSubrequest(c.req.raw) });
    if (c.req.method !== "GET" && headers.authorization === "Bearer sk_live_read")
      return c.json({ error: { code: "API_KEY_SCOPE", message: "read only" } }, 403);
    if (c.req.path === "/api/things/missing") return c.json({ error: { code: "NOT_FOUND", message: "Not found" } }, 404);
    return c.json({ echoed: { method: c.req.method, path: c.req.path, body: body ? JSON.parse(body) : null } }, c.req.method === "POST" ? 201 : 200);
  });
  const handler = createAppMcpHandler({
    tools: { version: 1, tools: TOOLS },
    authenticate,
    audit: {
      record: async (_db, workspaceId, entry) => {
        if (options.auditFails) throw new Error("D1 down");
        audited.push({ workspaceId, entry: entry as unknown as Record<string, unknown> });
        return {};
      },
    },
    dispatch: (request, e) => inner.fetch(request, e as never),
  });
  const outer = new Hono();
  if (options.requestIds) outer.use("*", requestIds());
  outer.all("/mcp", (c) => handler(c));
  const post = async (body: unknown, headers: Record<string, string> = {}, extraEnv: Record<string, unknown> = {}) => {
    const res = await outer.fetch(
      new Request("https://app.example/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer sk_live_full", ...headers },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
      { DB: db, ...extraEnv },
    );
    const text = await res.text();
    return { status: res.status, headers: res.headers, json: (text ? JSON.parse(text) : null) as Record<string, any> | null };
  };
  return { audited, seen, post, outer };
}

const call = (name: string, args: Record<string, unknown>, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

beforeEach(async () => {
  await db.prepare("DROP TABLE IF EXISTS px_rate_limits").run();
  await applyMigration(db, PX_RATE_LIMITS_DDL);
});

describe("the app MCP handler (story 3.8)", () => {
  test("initialize negotiates an initialize-era version: the client's when supported, else the latest; no session id", async () => {
    const { post } = world();
    const known = await post({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    });
    expect(known.status).toBe(200);
    expect(known.json!.result.protocolVersion).toBe("2025-06-18");
    expect(known.json!.result.capabilities).toEqual({ tools: { listChanged: false } });
    expect(known.headers.get("mcp-session-id")).toBeNull();
    const unknown = await post({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } });
    expect(unknown.json!.result.protocolVersion).toBe(APP_MCP_LEGACY_VERSIONS[0]);
    // A later request naming a version this server does not speak is refused.
    const badHeader = await post({ jsonrpc: "2.0", id: 3, method: "tools/list" }, { "mcp-protocol-version": "1999-01-01" });
    expect(badHeader.status).toBe(400);
    expect(badHeader.json!.error.code).toBe(-32022);
    expect(badHeader.json!.error.data.supported).toEqual(APP_MCP_SUPPORTED_VERSIONS);
    // The initialized notification gets 202 and nothing else.
    const note = await post({ jsonrpc: "2.0", method: "notifications/initialized" }, { "mcp-protocol-version": "2025-06-18" });
    expect(note.status).toBe(202);
    expect(note.json).toBeNull();
  });

  test("a modern (2026-07-28) request is served statelessly; headers must match the body; discover lists the versions", async () => {
    const { post } = world();
    const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" } };
    const discover = await post(
      { jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: meta } },
      { "mcp-protocol-version": "2026-07-28", "mcp-method": "server/discover" },
    );
    expect(discover.status).toBe(200);
    expect(discover.json!.result).toMatchObject({ resultType: "complete", supportedVersions: APP_MCP_SUPPORTED_VERSIONS, capabilities: { tools: {} } });
    const listed = await post(
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: meta } },
      { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" },
    );
    expect(listed.json!.result.resultType).toBe("complete");
    expect(listed.json!.result.tools.map((t: { name: string }) => t.name)).toEqual([
      "list_things",
      "create_things",
      "get_things",
      "get_thing_part",
      "big_answer",
      "create_things_once",
    ]);
    const called = await post(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_things", arguments: { id: "t1" }, _meta: meta } },
      { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": `=?base64?${btoa("get_things")}?=` },
    );
    expect(called.json!.result.structuredContent).toEqual({ status: 200, body: { echoed: { method: "GET", path: "/api/things/t1", body: null } } });
    // Mismatched or missing headers: 400 HeaderMismatch.
    const noHeader = await post({ jsonrpc: "2.0", id: 4, method: "tools/list", params: { _meta: meta } }, { "mcp-method": "tools/list" });
    expect([noHeader.status, noHeader.json!.error.code]).toEqual([400, -32020]);
    const wrongName = await post(
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_things", arguments: { id: "t1" }, _meta: meta } },
      { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "create_things" },
    );
    expect([wrongName.status, wrongName.json!.error.code]).toEqual([400, -32020]);
    const future = { ...meta, "io.modelcontextprotocol/protocolVersion": "2099-01-01" };
    const unsupported = await post(
      { jsonrpc: "2.0", id: 6, method: "tools/list", params: { _meta: future } },
      { "mcp-protocol-version": "2099-01-01", "mcp-method": "tools/list" },
    );
    expect([unsupported.status, unsupported.json!.error.code]).toEqual([400, -32022]);
    expect(unsupported.json!.error.data).toEqual({ supported: APP_MCP_SUPPORTED_VERSIONS, requested: "2099-01-01" });
    const unknownMethod = await post(
      { jsonrpc: "2.0", id: 7, method: "resources/list", params: { _meta: meta } },
      { "mcp-protocol-version": "2026-07-28", "mcp-method": "resources/list" },
    );
    expect([unknownMethod.status, unknownMethod.json!.error.code]).toEqual([404, -32601]);
  });

  test("a tool call is the HTTP request: the bearer header only, the route's status and body back, attempt and outcome rows without arguments", async () => {
    const { post, seen, audited } = world();
    const created = await post(call("create_things", { body: { title: "secret-title" } }), {
      cookie: "better-auth.session_token=abc",
      "x-workspace-id": "ws_b",
      "x-test-user": "mallory",
      "cf-connecting-ip": "203.0.113.9",
    });
    expect(created.status).toBe(200);
    expect(created.json!.result.isError).toBeUndefined();
    expect(created.json!.result.structuredContent).toEqual({
      status: 201,
      body: { echoed: { method: "POST", path: "/api/things", body: { title: "secret-title" } } },
    });
    const sent = seen.at(-1)!;
    expect(sent.headers.authorization).toBe("Bearer sk_live_full");
    expect(sent.headers.cookie).toBeUndefined();
    expect(sent.headers["x-workspace-id"]).toBeUndefined();
    expect(sent.headers["x-test-user"]).toBeUndefined();
    expect(sent.headers["cf-connecting-ip"]).toBe("203.0.113.9");
    // The re-entry request is marked in-process (no header can do that), so the key's per-IP limiter skips it.
    expect(sent.marked).toBe(true);
    expect(isAppMcpSubrequest(new Request("https://app.example/api/things"))).toBe(false);
    const row = (metadata: Record<string, unknown>) => ({
      workspaceId: "ws_a",
      entry: { actorId: "apikey:key_full", actorType: "user", action: APP_MCP_AUDIT_ACTION, targetType: "mcp_tool", targetId: "create_things", metadata },
    });
    expect(audited).toEqual([
      row({ tool: "create_things", keyId: "key_full", phase: "attempt", method: "POST", path: "/api/things" }),
      row({ tool: "create_things", keyId: "key_full", phase: "outcome", method: "POST", path: "/api/things", status: 201 }),
    ]);
    expect(JSON.stringify(audited)).not.toContain("secret-title");
    expect(JSON.stringify(audited)).not.toContain("sk_live_full");
    // A refused route is a tool error with the route's own answer.
    const missing = await post(call("get_things", { id: "missing" }));
    expect(missing.json!.result).toMatchObject({ isError: true, structuredContent: { status: 404, body: { error: { code: "NOT_FOUND" } } } });
    expect(audited.at(-1)!.entry.metadata).toMatchObject({ status: 404 });
    // Path params are encoded; unknown arguments are refused before anything is sent, and the refusal is audited with its
    // reason (never the values).
    const before = seen.length;
    const extra = await post(call("get_things", { id: "x", workspaceId: "ws_b" }));
    expect(extra.json!.result).toMatchObject({ isError: true });
    expect(extra.json!.result.content[0].text).toContain('unknown argument "workspaceId"');
    expect(seen.length).toBe(before);
    expect(audited.at(-1)!.entry.metadata).toEqual({
      tool: "get_things",
      keyId: "key_full",
      phase: "refused",
      reason: "invalid-arguments",
      method: "GET",
      path: "/api/things/{id}",
    });
    expect(JSON.stringify(audited.at(-1))).not.toContain("ws_b");
    const unknownTool = await post(call("drop table!", {}));
    expect(unknownTool.json!.error.code).toBe(-32602);
    expect(audited.at(-1)!.entry).toMatchObject({ targetId: "drop_table_", metadata: { phase: "refused", reason: "unknown-tool" } });
    expect(buildToolRequest(TOOLS[2]!, { id: "../../admin" }, "https://a.example")).toEqual({
      ok: true,
      url: "https://a.example/api/things/..%2F..%2Fadmin",
      body: undefined,
    });
  });

  test("a read-only key lists read tools only, and a write tool it calls anyway is refused exactly as over HTTP (audited as over-scope)", async () => {
    const { post, audited } = world();
    const listed = await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization: "Bearer sk_live_read" });
    expect(listed.json!.result.tools.map((t: { name: string }) => t.name)).toEqual(["list_things", "get_things", "get_thing_part", "big_answer"]);
    const write = await post(call("create_things", { body: { title: "x" } }), { authorization: "Bearer sk_live_read" });
    expect(write.json!.result).toMatchObject({ isError: true, structuredContent: { status: 403, body: { error: { code: "API_KEY_SCOPE" } } } });
    expect(audited.map((a) => a.entry.metadata)).toEqual([
      expect.objectContaining({ phase: "attempt", reason: "over-scope", keyId: "key_read" }),
      expect.objectContaining({ phase: "outcome", reason: "over-scope", status: 403 }),
    ]);
  });

  test("the audit log unavailable: the call is refused with a JSON-RPC error and nothing is dispatched", async () => {
    const { post, seen } = world({ auditFails: true });
    const res = await post(call("create_things", { body: { title: "x" } }));
    expect(res.status).toBe(503);
    expect(res.json!.error).toMatchObject({ code: -32603, data: { code: "AUDIT_UNAVAILABLE" } });
    expect(res.json!.id).toBe(1);
    expect(seen).toEqual([]);
    expect((await post(call("get_things", { id: "x", extra: 1 }))).status).toBe(503);
  });

  test('path parameters: "." and ".." are refused; the URL must be the tool\'s own route, one encoded segment per parameter', async () => {
    const { post, seen } = world();
    for (const args of [{ id: ".." }, { id: "." }, { id: "" }] as Array<Record<string, unknown>>) {
      expect(buildToolRequest(TOOLS[2]!, args, "https://a.example").ok, JSON.stringify(args)).toBe(false);
    }
    // Two parameters: neither can climb out of the template, alone or together.
    for (const args of [
      { id: "..", part: ".." },
      { id: "x", part: ".." },
      { id: ".", part: "readyz" },
    ]) {
      expect(buildToolRequest(TOOLS[3]!, args, "https://a.example").ok, JSON.stringify(args)).toBe(false);
      const res = await post(call("get_thing_part", args));
      expect(res.json!.result.isError).toBe(true);
    }
    expect(seen).toEqual([]);
    expect(buildToolRequest(TOOLS[3]!, { id: "a/b", part: "%2e%2e" }, "https://a.example")).toEqual({
      ok: true,
      url: "https://a.example/api/things/a%2Fb/parts/%252e%252e",
      body: undefined,
    });
    const ok = await post(call("get_thing_part", { id: "t1", part: "p2" }));
    expect(ok.json!.result.structuredContent.body.echoed.path).toBe("/api/things/t1/parts/p2");
  });

  test("no bearer, a cookie only, or an unknown key: 401; a browser Origin that is not allowed: 403; GET and DELETE: 405", async () => {
    const { outer } = world();
    const send = (headers: Record<string, string>, method = "POST") =>
      outer.fetch(
        new Request("https://app.example/mcp", {
          method,
          headers: { "content-type": "application/json", ...headers },
          ...(method === "POST" ? { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) } : {}),
        }),
        { DB: db },
      );
    for (const headers of [{}, { cookie: "better-auth.session_token=abc" }, { "x-api-key": "sk_live_full" }] as Array<Record<string, string>>) {
      const res = await send(headers);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain("Bearer");
      const body = (await res.json()) as { error: { code: number; message: string } };
      expect(body.error.code).toBe(-32600);
      expect(JSON.stringify(body)).not.toMatch(/at \w+ \(/); // no stack trace
    }
    expect((await send({ authorization: "Bearer sk_live_nope" })).status).toBe(401);
    expect((await send({ authorization: "Bearer sk_live_full", origin: "https://evil.example" })).status).toBe(403);
    expect((await send({ authorization: "Bearer sk_live_full", origin: "https://app.example" })).status).toBe(200);
    expect((await send({ authorization: "Bearer sk_live_full", origin: "null" })).status).toBe(403);
    // A refusal whose id could not be read still carries "id": null.
    const noKeyBody = (await (await send({})).json()) as Record<string, unknown>;
    expect("id" in noKeyBody && noKeyBody.id === null).toBe(true);
    expect((await send({ authorization: "Bearer sk_live_full" }, "GET")).status).toBe(405);
    expect((await send({ authorization: "Bearer sk_live_full" }, "DELETE")).status).toBe(405);
  });

  test("an allowed browser origin gets its preflight and CORS headers (exact origin, no credentials); another is refused", async () => {
    const { outer } = world();
    const preflight = (origin: string) =>
      outer.fetch(
        new Request("https://app.example/mcp", {
          method: "OPTIONS",
          headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "authorization, content-type" },
        }),
        { DB: db, PX_ALLOWED_ORIGINS: "https://agent.example" },
      );
    const allowed = await preflight("https://agent.example");
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get("access-control-allow-origin")).toBe("https://agent.example");
    expect(allowed.headers.get("access-control-allow-methods")).toBe("POST");
    expect(allowed.headers.get("access-control-allow-headers")).toContain("mcp-protocol-version");
    expect(allowed.headers.get("access-control-allow-headers")).toContain("authorization");
    expect(allowed.headers.get("access-control-allow-credentials")).toBeNull();
    expect((await preflight("https://evil.example")).status).toBe(403);
    const call = await outer.fetch(
      new Request("https://app.example/mcp", {
        method: "POST",
        headers: { origin: "https://agent.example", authorization: "Bearer sk_live_full", "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
      { DB: db, PX_ALLOWED_ORIGINS: "https://agent.example" },
    );
    expect(call.status).toBe(200);
    expect(call.headers.get("access-control-allow-origin")).toBe("https://agent.example");
    expect(call.headers.get("access-control-allow-credentials")).toBeNull();
    // Story 4.28: the caller can read the request ID.
    expect(call.headers.get("access-control-expose-headers")).toBe("x-request-id");
    // Without an Origin (a program), no CORS headers and OPTIONS is not a preflight.
    const plain = await outer.fetch(new Request("https://app.example/mcp", { method: "OPTIONS" }), { DB: db });
    expect(plain.status).toBe(405);
  });

  test("chunked bodies are capped as they stream; a streamed answer over the result cap is a tool error", async () => {
    const { outer, post } = world();
    const chunked = (bytes: number) => {
      let sent = 0;
      const piece = new TextEncoder().encode("x".repeat(8 * 1024));
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= bytes) return controller.close();
          sent += piece.byteLength;
          controller.enqueue(piece);
        },
      });
    };
    const big = await outer.fetch(
      new Request("https://app.example/mcp", {
        method: "POST",
        headers: { authorization: "Bearer sk_live_full", "content-type": "application/json" },
        body: chunked(APP_MCP_MAX_BODY_BYTES * 4),
        duplex: "half",
      } as RequestInit),
      { DB: db },
    );
    expect(big.status).toBe(413);
    const answer = await post(call("big_answer", {}));
    expect(answer.json!.result.isError).toBe(true);
    expect(answer.json!.result.content[0].text).toContain("more than");
  });

  test("story 4.28: a tool call's inner request carries the outer request's ID", async () => {
    const { post, seen } = world({ requestIds: true });
    const echoed = await post(call("get_things", { id: "t1" }), { "x-request-id": "caller-trace-0001" });
    expect(echoed.headers.get("x-request-id")).toBe("caller-trace-0001");
    expect(seen.at(-1)!.headers["x-request-id"]).toBe("caller-trace-0001");
    const fresh = await post(call("get_things", { id: "t1" }, 2));
    expect(fresh.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
    expect(seen.at(-1)!.headers["x-request-id"]).toBe(fresh.headers.get("x-request-id"));
  });

  test("batches, oversized bodies and bad JSON are refused; errors carry no stack", async () => {
    const { post } = world();
    const batch = await post([
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
    ]);
    expect([batch.status, batch.json!.error.code]).toEqual([400, -32600]);
    const big = await post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { pad: "x".repeat(APP_MCP_MAX_BODY_BYTES) } });
    expect(big.status).toBe(413);
    const bad = await post("{not json");
    expect([bad.status, bad.json!.error.code]).toEqual([400, -32700]);
  });

  test("each key has its own limit: over it, 429 as a JSON-RPC error; another key is unaffected", async () => {
    const { post } = world();
    const limits = { PX_RATE_LIMITS: JSON.stringify({ "mcp-key": { limit: 2, windowSeconds: 60 } }) };
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    expect((await post(ping, {}, limits)).status).toBe(200);
    expect((await post(ping, {}, limits)).status).toBe(200);
    const limited = await post(ping, {}, limits);
    expect(limited.status).toBe(429);
    expect(limited.json!.error.data.code).toBe("RATE_LIMITED");
    expect(limited.headers.get("retry-after")).toMatch(/^\d+$/);
    expect((await post(ping, { authorization: "Bearer sk_live_read" }, limits)).status).toBe(200);
  });

  test("idempotencyKey (story 6.11): sent as the Idempotency-Key header only, on a tool that declares it; refused on any other", async () => {
    const { post, seen, audited } = world();
    const once = await post(call("create_things_once", { body: { title: "t" }, idempotencyKey: "retry-1" }), { "idempotency-key": "from-the-caller" });
    expect(once.json!.result.structuredContent).toMatchObject({ status: 201 });
    const sent = seen.at(-1)!;
    expect(sent.headers["idempotency-key"]).toBe("retry-1");
    // The argument is a header, never part of the body; the caller's own Idempotency-Key header is never forwarded.
    expect(JSON.parse(sent.body)).toEqual({ title: "t" });
    expect(JSON.stringify(audited)).not.toContain("retry-1");
    // Without it: no header at all (the caller's is not passed on either).
    await post(call("create_things_once", { body: { title: "t" } }), { "idempotency-key": "from-the-caller" });
    expect(seen.at(-1)!.headers["idempotency-key"]).toBeUndefined();
    await post(call("create_things", { body: { title: "t" } }), { "idempotency-key": "from-the-caller" });
    expect(seen.at(-1)!.headers["idempotency-key"]).toBeUndefined();
    // A tool whose route reads no Idempotency-Key refuses the argument as unknown; nothing is sent.
    const before = seen.length;
    const refused = await post(call("create_things", { body: { title: "t" }, idempotencyKey: "retry-1" }));
    expect(refused.json!.result).toMatchObject({ isError: true });
    expect(refused.json!.result.content[0].text).toContain('unknown argument "idempotencyKey"');
    expect(seen.length).toBe(before);
    // Bad values are refused before anything is sent.
    for (const idempotencyKey of ["", "x".repeat(201), 42, "line\nbreak"]) {
      expect(buildToolRequest(TOOLS[5]!, { body: {}, idempotencyKey }, "https://a.example").ok, JSON.stringify(idempotencyKey)).toBe(false);
    }
    expect(buildToolRequest({ ...TOOLS[5]!, idempotencyKey: "required" }, { body: {} }, "https://a.example")).toEqual({
      ok: false,
      message: '"idempotencyKey" is required',
    });
    expect(buildToolRequest(TOOLS[5]!, { body: {}, idempotencyKey: "k" }, "https://a.example")).toEqual({
      ok: true,
      url: "https://a.example/api/things",
      body: "{}",
      idempotencyKey: "k",
    });
  });

  test("decodes the base64 sentinel form of a header value", () => {
    expect(decodeMcpHeaderValue("plain")).toBe("plain");
    expect(decodeMcpHeaderValue(`=?base64?${btoa("get_things")}?=`)).toBe("get_things");
    expect(decodeMcpHeaderValue("=?base64?***?=")).toBe("=?base64?***?=");
  });
});
