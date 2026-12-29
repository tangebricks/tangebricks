// Story 14.14: the hook under the real ExecutionContext of the Workers runtime.
import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { Hono } from "hono";
import { afterEach, expect, test, vi } from "vitest";
import { applyMigration, createAppMcpHandler, handleRequestError, PX_RATE_LIMITS_DDL, REQUEST_ID_HEADER, requestIds } from "../src/index.ts";
import type { AppMcpTool, D1Like, RequestErrorReport } from "../src/index.ts";

afterEach(() => vi.restoreAllMocks());

test("a report runs to its end under waitUntil, after the response", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const got: RequestErrorReport[] = [];
  const app = new Hono();
  app.use(
    "*",
    requestIds({
      reportError: async (report) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        got.push(report);
      },
    }),
  );
  app.onError(handleRequestError);
  app.get("/x", () => {
    throw new RangeError("planted");
  });
  const ctx = createExecutionContext();
  const res = await app.fetch(new Request("https://app.example/x"), {}, ctx as never);
  expect(res.status).toBe(500);
  expect(got).toEqual([]);
  await waitOnExecutionContext(ctx);
  expect(got).toEqual([{ requestId: res.headers.get(REQUEST_ID_HEADER), method: "GET", route: "/x", status: 500, errorName: "RangeError" }]);
});

test("a hook that throws leaves the 500 as it is, and a thrown string is still reported", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const lines = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const got: RequestErrorReport[] = [];
  const app = new Hono();
  app.use(
    "*",
    requestIds({
      reportError: (report) => {
        got.push(report);
        throw new Error("planted");
      },
    }),
  );
  app.onError(handleRequestError);
  app.get("/x", () => {
    throw new RangeError("planted");
  });
  app.get("/string", () => {
    throw "planted";
  });
  const first = createExecutionContext();
  const res = await app.fetch(new Request("https://app.example/x"), {}, first as never);
  expect([res.status, await res.text()]).toEqual([500, "Internal Server Error"]);
  await waitOnExecutionContext(first);
  const second = createExecutionContext();
  await expect(Promise.resolve(app.fetch(new Request("https://app.example/string"), {}, second as never))).rejects.toBe("planted");
  await waitOnExecutionContext(second);
  expect(got.map((r) => r.route)).toEqual(["/x", "/string"]);
  expect(lines.mock.calls.map(([l]) => (JSON.parse(l as string) as { reason: string }).reason)).toEqual(["failed", "failed"]);
  expect(JSON.stringify(lines.mock.calls)).not.toContain("planted");
});

test("an error inside an /mcp tool call is reported once, and only after the /mcp response is ready", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const db = env.DB as unknown as D1Like;
  await applyMigration(db, PX_RATE_LIMITS_DDL);
  const tool: AppMcpTool = {
    name: "break_it",
    description: "A route that throws",
    method: "GET",
    path: "/api/break",
    pathParams: [],
    queryParams: [],
    body: "none",
    readOnly: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  };
  const order: string[] = [];
  const got: RequestErrorReport[] = [];
  const app = new Hono();
  app.use(
    "*",
    requestIds({
      reportError: (report) => {
        order.push("hook");
        got.push(report);
      },
    }),
  );
  app.onError(handleRequestError);
  app.get("/api/break", () => {
    throw new RangeError("planted");
  });
  const handler = createAppMcpHandler({
    tools: { version: 1, tools: [tool] },
    authenticate: async () => ({ ok: true, caller: { keyId: "key_a", workspaceId: "ws_a", actorId: "apikey:key_a", allowsMethod: () => true } }),
    audit: {
      // Slow, as a database write is: the hook must not start while the outer request is still at work.
      record: async (_db, _ws, entry) => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        order.push(String(entry.metadata?.phase));
      },
    },
    dispatch: (request, e, ctx) => app.fetch(request, e as never, ctx as never),
  });
  app.all("/mcp", (c) => handler(c));
  const ctx = createExecutionContext();
  const res = await app.fetch(
    new Request("https://app.example/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer sk_live_full" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "break_it", arguments: {} } }),
    }),
    { DB: db },
    ctx as never,
  );
  order.push("response");
  expect(res.status).toBe(200);
  await waitOnExecutionContext(ctx);
  expect(order).toEqual(["attempt", "outcome", "response", "hook"]);
  expect(got).toEqual([{ requestId: res.headers.get(REQUEST_ID_HEADER), method: "GET", route: "/api/break", status: 500, errorName: "RangeError" }]);
});
