// Story 6.11: brick routes declared one by one are MCP tools on the assembled app, and a tool call is exactly the HTTP
// request. Attacked on the route-permissions app (ROUTE_PERMISSIONS_BLUEPRINT: the segment bricks, with rbac-policy,
// subscription-plans, metered-usage, edge-traffic-armor, in-app-notifications, public-api-keys and audit-trail, so /mcp is
// mounted) in workerd. Alice owns workspace A (Carol is a member there), Bob owns workspace B. Every row compares a tool
// call with the same request sent over plain HTTP with the same key: the same status and the same body.
//
//   - an admin key lists the brick tools beside nothing else: never an operator, webhook, self, auth or key route, nor a
//     route whose permission no key can hold (rbac-policy's owner-only role routes); each listed tool succeeds with it;
//   - a read-only key lists GET tools only, and a write it calls anyway gets 403, as over HTTP;
//   - a member key calling an admin tool gets 403 FORBIDDEN_PERMISSION, as over HTTP;
//   - workspace A's key sees A's rows only; B's rule is not found, the same as over HTTP, and stays;
//   - an invalid body gets the same 400 and body;
//   - the checkout's rate limit is the same bucket over MCP and HTTP: 429 after the limit, whichever way the calls came;
//   - an idempotencyKey replays as the Idempotency-Key header does over HTTP; a tool whose route reads none refuses it.
import { env } from "cloudflare:workers";
import { describe, expect, test, vi } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { call, joinAsMember, resetAndMigrate } from "./support/assembled-app.ts";
import type { App } from "./support/assembled-app.ts";

const entryLoaders = import.meta.glob("../../../out/route-permissions/src/index.ts") as Record<string, () => Promise<{ default: App }>>;
const app = (await Object.values(entryLoaders)[0]?.())?.default;
const toolFiles = import.meta.glob("../../../out/route-permissions/mcp-tools.json", { eager: true, import: "default" }) as Record<
  string,
  { version: number; tools: Array<{ name: string; method: string; path: string; readOnly: boolean; brick?: string; idempotencyKey?: string }> }
>;
const toolSet = Object.values(toolFiles)[0];
const sql = import.meta.glob("../../../out/route-permissions/migrations/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const db = env.DB as unknown as D1Like;

type Json = Record<string, any>;
type Answer = { status: number; body: unknown };

async function http(
  method: string,
  path: string,
  opts: { user?: string; ws?: string; key?: string; body?: unknown; headers?: Record<string, string>; env?: unknown } = {},
): Promise<Answer> {
  const { key, headers, ...rest } = opts;
  const res = await call(app!, method, path, { ...rest, headers: { ...headers, ...(key ? { authorization: `Bearer ${key}` } : {}) } });
  let body: unknown = res.text;
  try {
    body = res.text.length > 0 ? JSON.parse(res.text) : null;
  } catch {
    body = res.text;
  }
  return { status: res.status, body };
}

let nextId = 1;
async function mcp(key: string, method: string, params: Json = {}, envOverride?: unknown): Promise<{ status: number; json: Json }> {
  const res = await app!.fetch(
    new Request("https://example.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
    }),
    envOverride ?? (env as unknown),
  );
  return { status: res.status, json: (await res.json()) as Json };
}
/** A tool call's answer (`{ status, body }` of the route), or the tool error's text. */
async function tool(key: string, name: string, args: Json = {}, envOverride?: unknown): Promise<Answer & { isError: boolean; text: string }> {
  const res = await mcp(key, "tools/call", { name, arguments: args }, envOverride);
  expect(res.status, `${name}: ${JSON.stringify(res.json)}`).toBe(200);
  const result = res.json.result as Json;
  const structured = (result.structuredContent ?? { status: 0, body: null }) as Answer;
  return { ...structured, isError: result.isError === true, text: String(result.content?.[0]?.text ?? "") };
}
const names = async (key: string) => ((await mcp(key, "tools/list")).json.result.tools as Array<{ name: string }>).map((t) => t.name).sort();

/** Values that differ between two equal requests (fresh ids and clocks) are replaced, so the rest can be compared. */
const VOLATILE = new Set([
  "id",
  "eventId",
  "event_id",
  "orderId",
  "order_id",
  "created_at",
  "updated_at",
  "createdAt",
  "updatedAt",
  "timestamp",
  "read_at",
  "readAt",
]);
function normalised(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalised);
  if (typeof value !== "object" || value === null) return value;
  const volatile = (k: string, v: unknown) =>
    (VOLATILE.has(k) && (typeof v === "string" || typeof v === "number")) || (typeof v === "string" && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(v));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, volatile(k, v) ? "<volatile>" : normalised(v)]));
}

async function mintKey(ws: string, user: string, body: Json = {}): Promise<string> {
  const res = await http("POST", "/api/api-keys", { user, ws, body: { name: "brick-tools", ...body } });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return (res.body as Json).rawKey as string;
}

const ADMIN_TOOLS = [
  "add_ip_rule",
  "cancel_subscription",
  "change_subscription",
  "check_permission",
  "get_current_subscription",
  "get_unread_notification_count",
  "get_usage_summary",
  "list_armor_incidents",
  "list_ip_rules",
  "list_meters",
  "list_notifications",
  "record_usage_event",
  "remove_ip_rule",
  "send_notification",
  "start_recurring_subscription",
  "start_subscription_checkout",
];
const READ_TOOLS = [
  "check_permission",
  "get_current_subscription",
  "get_unread_notification_count",
  "get_usage_summary",
  "list_armor_incidents",
  "list_ip_rules",
  "list_meters",
  "list_notifications",
];
/** Owner-only routes (rbac-policy): an API key is a member or an admin and is never granted more, so they are not tools. */
const NO_KEY_CAN_CALL = ["list_roles", "create_role", "assign_role", "revoke_role"];

describe("brick routes as MCP tools on the route-permissions app (story 6.11)", () => {
  test("mcp-tools.json: the eligible declared brick routes, and no operator, webhook, self, auth or key route", () => {
    expect(toolSet, "out/route-permissions/mcp-tools.json was not assembled").toBeDefined();
    expect(toolSet!.tools.map((t) => t.name).sort()).toEqual(ADMIN_TOOLS);
    const routes = toolSet!.tools.map((t) => `${t.method} ${t.path}`);
    for (const never of [
      "POST /api/plans",
      "POST /api/plans/webhook",
      "GET /api/plans",
      "POST /api/meters",
      "PATCH /api/notifications/{id}/read",
      "POST /api/notifications/mark-all-read",
      "DELETE /api/notifications/{id}",
      "GET /api/api-keys",
      "POST /api/api-keys",
      "DELETE /api/api-keys/{id}",
    ])
      expect(routes, never).not.toContain(never);
    expect(toolSet!.tools.every((t) => !/^\/api\/(auth|platform|workspaces|api-keys|mcp)(\/|$)/.test(t.path))).toBe(true);
    expect(
      toolSet!.tools
        .filter((t) => t.idempotencyKey)
        .map((t) => t.name)
        .sort(),
    ).toEqual(["record_usage_event", "send_notification"]);
    for (const name of NO_KEY_CAN_CALL)
      expect(
        toolSet!.tools.map((t) => t.name),
        name,
      ).not.toContain(name);
  });

  test("every matrix row: a tool call answers exactly what the same HTTP request with the same key answers", { timeout: 120_000 }, async () => {
    expect(app, "out/route-permissions/src/index.ts was not assembled").toBeDefined();
    await resetAndMigrate(db, sql);
    const wsA = ((await http("POST", "/api/workspaces", { user: "alice", body: { name: "A" } })).body as Json).workspace.id as string;
    const wsB = ((await http("POST", "/api/workspaces", { user: "bob", body: { name: "B" } })).body as Json).workspace.id as string;
    await joinAsMember(app!, wsA, "alice", "carol");
    await db.prepare("INSERT INTO sub_plans (id, name, price_cents, billing_interval) VALUES ('team', 'Team', 0, 'month')").run();
    await db.prepare("INSERT INTO sub_plans (id, name, price_cents, billing_interval) VALUES ('pro', 'Pro', 49900, 'month')").run();
    await db.prepare("INSERT INTO meter_definitions (key, name, aggregation) VALUES ('tokens', 'Tokens', 'sum')").run();
    expect((await http("GET", "/api/subscriptions/current", { user: "alice", ws: wsA })).status).toBe(200);
    const bRule = await http("POST", "/api/armor/rules", { user: "bob", ws: wsB, body: { ipOrCidr: "203.0.113.66", action: "block" } });
    expect(bRule.status).toBe(201);

    const adminKey = await mintKey(wsA, "alice", { role: "admin" });
    const memberKey = await mintKey(wsA, "alice", { role: "member" });
    const readKey = await mintKey(wsA, "alice", { scopes: ["read"] });
    const called = new Set<string>();

    /** One row: `setup` runs before each side; the tool's answer and the HTTP answer must be equal (fresh ids and clocks aside). */
    async function same(
      key: string,
      name: string,
      args: Json,
      request: { method: string; path: string; body?: unknown; headers?: Record<string, string> },
      setup: () => Promise<unknown> = async () => {},
      envOverride?: unknown,
    ): Promise<Answer> {
      await setup();
      const viaMcp = await tool(key, name, args, envOverride);
      await setup();
      const viaHttp = await http(request.method, request.path, {
        key,
        ...(envOverride !== undefined ? { env: envOverride } : {}),
        ...(request.body !== undefined ? { body: request.body } : {}),
        headers: request.headers,
      });
      called.add(name);
      expect(normalised({ status: viaMcp.status, body: viaMcp.body }), name).toEqual(normalised(viaHttp));
      expect(viaMcp.isError, name).toBe(viaHttp.status >= 400);
      return viaHttp;
    }

    // 1. An admin key lists every brick tool; a read-only key the GET tools only.
    expect(await names(adminKey)).toEqual(ADMIN_TOOLS);
    expect(await names(memberKey)).toEqual(ADMIN_TOOLS);
    expect(await names(readKey)).toEqual(READ_TOOLS);

    // 2. Reads with the admin key.
    for (const [name, args, path] of [
      ["get_current_subscription", {}, "/api/subscriptions/current"],
      ["get_usage_summary", {}, "/api/usage"],
      ["list_meters", {}, "/api/meters"],
      ["list_armor_incidents", {}, "/api/armor/incidents"],
      ["list_notifications", { limit: 5, unreadOnly: true }, "/api/notifications?limit=5&unreadOnly=true"],
      ["get_unread_notification_count", {}, "/api/notifications/unread-count"],
      ["check_permission", { permission: "edge-traffic-armor/ip_rules.write" }, "/api/policies/check?permission=edge-traffic-armor%2Fip_rules.write"],
    ] as const) {
      const answer = await same(adminKey, name, args, { method: "GET", path });
      expect(answer.status, name).toBe(200);
    }
    // The owner-only role routes are not tools: calling one is an unknown tool, and nothing reaches the app.
    for (const name of NO_KEY_CAN_CALL) {
      const res = await mcp(adminKey, "tools/call", { name, arguments: {} });
      expect(res.json.error?.message, name).toBe(`Unknown tool: ${name}`);
    }
    expect(
      (
        await same(
          adminKey,
          "check_permission",
          { permission: "edge-traffic-armor/ip_rules.write" },
          {
            method: "GET",
            path: "/api/policies/check?permission=edge-traffic-armor%2Fip_rules.write",
          },
        )
      ).body,
    ).toMatchObject({ allowed: true });

    // 3. Writes with the admin key (owner/admin permissions).
    const rule = { ipOrCidr: "192.0.2.50", action: "block" };
    const removeRule = () => http("DELETE", "/api/armor/rules", { user: "alice", ws: wsA, body: { ipOrCidr: rule.ipOrCidr } });
    const addRule = () => http("POST", "/api/armor/rules", { user: "alice", ws: wsA, body: rule });
    expect((await same(adminKey, "add_ip_rule", { body: rule }, { method: "POST", path: "/api/armor/rules", body: rule }, removeRule)).status).toBe(201);
    expect(
      (
        await same(
          adminKey,
          "remove_ip_rule",
          { body: { ipOrCidr: rule.ipOrCidr } },
          { method: "DELETE", path: "/api/armor/rules", body: { ipOrCidr: rule.ipOrCidr } },
          addRule,
        )
      ).status,
    ).toBe(200);
    const backToFree = () => http("POST", "/api/subscriptions/change", { user: "alice", ws: wsA, body: { planId: "free" } });
    expect(
      (
        await same(
          adminKey,
          "change_subscription",
          { body: { planId: "team" } },
          { method: "POST", path: "/api/subscriptions/change", body: { planId: "team" } },
          backToFree,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await same(
          adminKey,
          "cancel_subscription",
          { body: { immediately: false } },
          { method: "POST", path: "/api/subscriptions/cancel", body: { immediately: false } },
          backToFree,
        )
      ).status,
    ).toBe(200);
    // A checkout on the configured Cashfree sandbox provider, with test keys in the Worker env and every outbound call
    // answered here (the egress guard's DNS lookup, then the provider's create-order call): never the network.
    const providerCalls: string[] = [];
    const fetchStub = vi.spyOn(globalThis, "fetch").mockImplementation(async (input: string | URL | Request) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.hostname === "cloudflare-dns.com") {
        const type = url.searchParams.get("type") === "AAAA" ? 28 : 1;
        const answer = type === 1 ? [{ name: url.searchParams.get("name"), type, TTL: 60, data: "151.101.1.1" }] : [];
        return new Response(JSON.stringify({ Status: 0, Answer: answer }), { headers: { "content-type": "application/dns-json" } });
      }
      providerCalls.push(`${url.hostname}${url.pathname}`);
      if (url.hostname === "sandbox.cashfree.com" && url.pathname === "/pg/orders")
        return new Response(JSON.stringify({ payment_session_id: "session_test_6_11", cf_order_id: 611 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      return new Response("not stubbed", { status: 599 });
    });
    const paid = { ...(env as unknown as Json), PX_PAYMENT_KEY_ID: "TEST-app-id", PX_PAYMENT_SECRET_KEY: "TEST-secret" };
    const clearOrders = () => db.prepare("DELETE FROM sub_plan_orders").run();
    // Story 14.12: this app leaves recurringSubscriptions off, so the route is not there, for a tool call either.
    const recurring = { planId: "pro" };
    const off = await same(
      adminKey,
      "start_recurring_subscription",
      { body: recurring },
      { method: "POST", path: "/api/subscriptions/start", body: recurring },
    );
    expect(off.status).toBe(404);

    const checkout = { planId: "pro", customerPhone: "9999999999" };
    try {
      const started = await same(
        adminKey,
        "start_subscription_checkout",
        { body: checkout },
        { method: "POST", path: "/api/subscriptions/checkout", body: checkout },
        clearOrders,
        paid,
      );
      expect(started.status).toBe(201);
      expect(started.body).toMatchObject({
        order: { planId: "pro", amountMinor: 49900, currency: "INR", status: "pending" },
        payment_session_id: "session_test_6_11",
      });
      expect(providerCalls).toEqual(["sandbox.cashfree.com/pg/orders", "sandbox.cashfree.com/pg/orders"]);
    } finally {
      fetchStub.mockRestore();
      await clearOrders();
    }
    expect(
      (
        await same(
          adminKey,
          "record_usage_event",
          { body: { meterKey: "tokens", value: 3 } },
          { method: "POST", path: "/api/events", body: { meterKey: "tokens", value: 3 } },
        )
      ).status,
    ).toBe(201);
    const note = { userId: "carol", title: "Hello", body: "From an agent" };
    expect((await same(adminKey, "send_notification", { body: note }, { method: "POST", path: "/api/notifications", body: note })).status).toBe(201);

    // 4. A member key calling an admin tool: 403 FORBIDDEN_PERMISSION, identical to HTTP.
    for (const [name, path, body] of [
      ["add_ip_rule", "/api/armor/rules", { ipOrCidr: "192.0.2.51", action: "block" }],
      ["send_notification", "/api/notifications", note],
      ["change_subscription", "/api/subscriptions/change", { planId: "team" }],
    ] as const) {
      const answer = await same(memberKey, name, { body }, { method: "POST", path, body });
      expect(answer.status, name).toBe(403);
      expect((answer.body as Json).error.code, name).toBe("FORBIDDEN_PERMISSION");
    }

    // 5. A read-only key calling a write tool: refused as over HTTP.
    const readWrite = await same(
      readKey,
      "add_ip_rule",
      { body: { ipOrCidr: "192.0.2.52", action: "block" } },
      {
        method: "POST",
        path: "/api/armor/rules",
        body: { ipOrCidr: "192.0.2.52", action: "block" },
      },
    );
    expect(readWrite.status).toBe(403);

    // 6. Workspace A's key: A's rows only; B's rule is not found (the same 404) and is still there.
    const listed = await same(adminKey, "list_ip_rules", {}, { method: "GET", path: "/api/armor/rules" });
    expect(JSON.stringify(listed.body)).not.toContain("203.0.113.66");
    const crossTenant = await same(
      adminKey,
      "remove_ip_rule",
      { body: { ipOrCidr: "203.0.113.66" } },
      {
        method: "DELETE",
        path: "/api/armor/rules",
        body: { ipOrCidr: "203.0.113.66" },
      },
    );
    expect(crossTenant.status).toBe(404);
    expect(JSON.stringify((await http("GET", "/api/armor/rules", { user: "bob", ws: wsB })).body)).toContain("203.0.113.66");

    // 7. An invalid body: the same 400 and body.
    const invalid = await same(
      adminKey,
      "add_ip_rule",
      { body: { ipOrCidr: 5, action: "nope" } },
      {
        method: "POST",
        path: "/api/armor/rules",
        body: { ipOrCidr: 5, action: "nope" },
      },
    );
    expect(invalid.status).toBe(400);
    expect((invalid.body as Json).error.code).toBe("VALIDATION_ERROR");

    // 8. idempotencyKey: the second call with a key replays, over MCP exactly as with the header over HTTP.
    const event = { meterKey: "tokens", value: 2 };
    const first = await tool(adminKey, "record_usage_event", { body: event, idempotencyKey: "evt-6-11" });
    expect(first.status).toBe(201);
    const replayMcp = await tool(adminKey, "record_usage_event", { body: event, idempotencyKey: "evt-6-11" });
    const replayHttp = await http("POST", "/api/events", { key: adminKey, body: event, headers: { "idempotency-key": "evt-6-11" } });
    expect(replayHttp.status).toBe(200);
    expect({ status: replayMcp.status, body: replayMcp.body }).toEqual(replayHttp);
    const sentOnce = await tool(adminKey, "send_notification", { body: note, idempotencyKey: "note-6-11" });
    expect(sentOnce.status).toBe(201);
    const noteReplayMcp = await tool(adminKey, "send_notification", { body: note, idempotencyKey: "note-6-11" });
    const noteReplayHttp = await http("POST", "/api/notifications", { key: adminKey, body: note, headers: { "idempotency-key": "note-6-11" } });
    expect(noteReplayHttp.status).toBe(200);
    expect({ status: noteReplayMcp.status, body: noteReplayMcp.body }).toEqual(noteReplayHttp);
    // A tool whose route reads no Idempotency-Key refuses the argument; nothing reaches the app.
    const before = JSON.stringify((await http("GET", "/api/armor/rules", { user: "alice", ws: wsA })).body);
    const unknownArg = await tool(adminKey, "add_ip_rule", { body: { ipOrCidr: "192.0.2.60", action: "block" }, idempotencyKey: "k" });
    expect(unknownArg.isError).toBe(true);
    expect(unknownArg.text).toContain('unknown argument "idempotencyKey"');
    expect(JSON.stringify((await http("GET", "/api/armor/rules", { user: "alice", ws: wsA })).body)).toBe(before);

    // 9. The checkout's rate limit (plans-checkout, per workspace) is one bucket for MCP and HTTP: with a limit of 2, the
    // third call in a window is 429 whichever way it comes. Windows are clock-aligned, so a run that straddles a minute
    // boundary is tried again (a fresh workspace each time, so no earlier count is in its bucket).
    const limited = { ...(env as unknown as Json), PX_RATE_LIMITS: JSON.stringify({ "plans-checkout": { limit: 2, windowSeconds: 60 } }) };
    const windowOf = () => Math.floor(Date.now() / 60_000);
    let statuses: number[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const ws = ((await http("POST", "/api/workspaces", { user: "alice", body: { name: `C${attempt}` } })).body as Json).workspace.id as string;
      const key = await mintKey(ws, "alice", { role: "admin" });
      const window = windowOf();
      const viaHttp1 = await http("POST", "/api/subscriptions/checkout", { key, body: { planId: "pro" }, env: limited });
      const viaMcp2 = await tool(key, "start_subscription_checkout", { body: { planId: "pro" } }, limited);
      const viaMcp3 = await tool(key, "start_subscription_checkout", { body: { planId: "pro" } }, limited);
      const viaHttp4 = await http("POST", "/api/subscriptions/checkout", { key, body: { planId: "pro" }, env: limited });
      if (windowOf() !== window) continue;
      statuses = [viaHttp1.status, viaMcp2.status, viaMcp3.status, viaHttp4.status];
      expect((viaMcp3.body as Json).code).toBe("RATE_LIMITED");
      // The same answer, apart from the seconds left in the window (the two calls may fall either side of a second).
      const withoutRetry = (body: unknown) => ({ ...(body as Json), retryAfter: typeof (body as Json).retryAfter });
      expect({ status: viaMcp3.status, body: withoutRetry(viaMcp3.body) }).toEqual({ status: viaHttp4.status, body: withoutRetry(viaHttp4.body) });
      break;
    }
    expect(statuses, "three tries in a row straddled a minute boundary").toEqual([503, 503, 429, 429]);
    // Every tool the keys list was called in a row above.
    expect([...called].sort()).toEqual(ADMIN_TOOLS);
  });
});
