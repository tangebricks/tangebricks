// Story 14.10: the MCP handler with an OAuth brick beside the API keys. The OAuth side here is a stand-in: these tests are
// about which authenticator a bearer value reaches, what the refusals say, and that nothing changes without one.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, test } from "vitest";
import { PX_RATE_LIMITS_DDL, applyMigration, createAppMcpHandler } from "../src/index.ts";
import type { AppMcpAuthenticator, AppMcpOAuth, AppMcpTool, D1Like } from "../src/index.ts";

const db = env.DB as unknown as D1Like;
const tool = (name: string, method: "GET" | "POST"): AppMcpTool => ({
  name,
  description: name,
  method,
  path: "/api/things",
  pathParams: [],
  queryParams: [],
  body: "none",
  readOnly: method === "GET",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
});

const keyCalls: string[] = [];
const authenticate: AppMcpAuthenticator = async (token) => {
  keyCalls.push(token);
  if (token !== "sk_live_read") return { ok: false, status: 401, code: "INVALID_API_KEY", message: "bad key" };
  return { ok: true, caller: { keyId: "k", workspaceId: "ws_a", actorId: "apikey:k", allowsMethod: (m) => m === "GET" } };
};
const oauth: AppMcpOAuth = {
  handles: (token) => token.startsWith("mcpat_"),
  authenticate: async (token) => {
    if (!/^mcpat_(one|two)$/.test(token)) return { ok: false, status: 401, code: "INVALID_TOKEN", message: "bad token" };
    return {
      ok: true,
      caller: { keyId: token, workspaceId: "ws_a", actorId: `apikey:${token}`, userId: "u1", limitKey: "oauth:u1:ws_a", allowsMethod: (m) => m === "GET" },
    };
  },
  challenge: (_request, reason) => `Bearer test="${reason}"`,
};

const audits: Array<Record<string, unknown>> = [];
const dispatched: string[] = [];
const make = (withOAuth: boolean) =>
  createAppMcpHandler({
    tools: [tool("list_things", "GET"), tool("create_things", "POST")],
    authenticate,
    ...(withOAuth ? { oauth } : {}),
    audit: {
      record: async (_db, _ws, entry) => {
        audits.push(entry.metadata ?? {});
      },
    },
    dispatch: (request) => {
      dispatched.push(request.method);
      return Response.json({ ok: true });
    },
  });
const send = (withOAuth: boolean, token: string | null, name?: string, vars: Record<string, unknown> = {}) =>
  make(withOAuth)({
    req: {
      raw: new Request("https://example.test/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: name ? "tools/call" : "tools/list", ...(name ? { params: { name } } : {}) }),
      }),
    },
    env: { ...(env as unknown as Record<string, unknown>), ...vars },
  });

beforeEach(async () => {
  await db.prepare("DROP TABLE IF EXISTS px_rate_limits").run();
  await applyMigration(db, PX_RATE_LIMITS_DDL);
  keyCalls.length = audits.length = dispatched.length = 0;
});

describe("without an OAuth brick", () => {
  test("a missing and an unknown bearer get the plain 401, and an OAuth-looking token is only a bad key", async () => {
    for (const token of [null, "mcpat_one"]) {
      const res = await send(false, token);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe('Bearer realm="mcp"');
    }
    expect(keyCalls).toEqual(["mcpat_one"]);
  });
});

describe("with an OAuth brick", () => {
  test("a refusal carries the OAuth challenge; a token never reaches the key authenticator, nor a key the OAuth one", async () => {
    expect((await send(true, null)).headers.get("www-authenticate")).toBe('Bearer test="none"');
    expect((await send(true, "mcpat_bad")).headers.get("www-authenticate")).toBe('Bearer test="invalid"');
    expect((await send(true, "mcpat_one")).status).toBe(200);
    expect(keyCalls).toEqual([]);
    expect((await send(true, "sk_live_read")).status).toBe(200);
    expect(keyCalls).toEqual(["sk_live_read"]);
  });

  test("a write with a read token is 403 insufficient scope, audited with the person, and never sent", async () => {
    const res = await send(true, "mcpat_one", "create_things");
    expect(res.status).toBe(403);
    expect(res.headers.get("www-authenticate")).toBe('Bearer test="insufficientScope"');
    expect(dispatched).toEqual([]);
    expect(audits).toEqual([expect.objectContaining({ phase: "refused", reason: "over-scope", userId: "u1" })]);
  });

  test("a read-only API key's write is still sent into the app, as before", async () => {
    expect((await send(true, "sk_live_read", "create_things")).status).toBe(200);
    expect(dispatched).toEqual(["POST"]);
  });

  test("two connections of one person to one workspace share one request limit", async () => {
    const vars = { PX_RATE_LIMITS: '{"mcp-key":{"limit":1,"windowSeconds":60}}' };
    expect((await send(true, "mcpat_one", undefined, vars)).status).toBe(200);
    expect((await send(true, "mcpat_two", undefined, vars)).status).toBe(429);
  });
});
