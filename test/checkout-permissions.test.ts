// Story 14.46: who may start a payment and read sessions and invoices of checkout-gateway, with the real workspace
// middleware, and with a grant that rbac-policy holds.
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import { API_KEY_AUTHENTICATION, AUTHENTICATED_BY_VAR, applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { createFakeGateway } from "../bricks/credit-wallet/src/gateway.ts";
import { createCheckoutRoutes } from "../bricks/checkout-gateway/src/index.ts";
import { workspaceMiddleware } from "../bricks/multi-workspace/src/index.ts";
import { RbacService, permissionResolverMiddleware } from "../bricks/rbac-policy/src/index.ts";

const db = env.DB as unknown as D1Like;
const sql = import.meta.glob("../bricks/{multi-workspace,rbac-policy,checkout-gateway}/migrations/*.sql", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;
const WS = "ws_shop";

/** `x-key-role`: the request comes with an API key of that role. */
function appWith(options: { rbac?: boolean; gateway?: boolean } = {}) {
  const app = new Hono<any>();
  app.use("*", async (c, next) => {
    const uid = c.req.header("x-test-user") ?? "";
    c.set("user", { uid, email: `${uid}@shop.test` });
    const keyRole = c.req.header("x-key-role");
    if (keyRole) {
      c.set(AUTHENTICATED_BY_VAR, API_KEY_AUTHENTICATION);
      c.set("ctx", Object.freeze({ userId: uid, workspaceId: WS, role: keyRole }));
    }
    await next();
  });
  if (options.rbac) app.use("*", permissionResolverMiddleware as never);
  for (const path of ["/checkout/sessions", "/checkout/sessions/*", "/checkout/invoices", "/checkout/invoices/*"]) app.use(path, workspaceMiddleware as never);
  app.route("/", createCheckoutRoutes(options.gateway ? { gateway: createFakeGateway(), currency: "INR" } : {}) as never);
  return async (method: string, path: string, user: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.request(
      `http://localhost${path}`,
      { method, headers: { "x-test-user": user, "x-workspace-id": WS, ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) },
      { DB: db },
    );
    return { status: res.status, json: (await res.json()) as any };
  };
}
const ORDER = { lineItems: [{ description: "Course", quantity: 1, unitAmountCents: 5000 }], metadata: { course: "c1" } };
const DENIED = (permission: string) => ({ error: { code: "FORBIDDEN_PERMISSION" }, permission: `checkout-gateway/${permission}` });

async function invoiceFor(sessionId: string): Promise<string> {
  await db
    .prepare(
      "INSERT INTO pay_invoices (id, session_id, workspace_id, invoice_number, subtotal_cents, total_cents, line_items_json, billing_details_json) " +
        `VALUES ('inv_1', ?, ?, 'INV-1', 5000, 5000, '[{"description":"Course","quantity":1,"unitAmountCents":5000}]', '{"name":"Shop"}')`,
    )
    .bind(sessionId, WS)
    .run();
  return "inv_1";
}

beforeEach(async () => {
  expect.hasAssertions();
  for (const table of [
    "pay_invoices",
    "pay_checkout_sessions",
    "rbac_role_assignments",
    "rbac_permissions",
    "rbac_roles",
    "mw_invites",
    "mw_members",
    "mw_workspaces",
  ])
    await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  for (const file of Object.keys(sql).sort()) await applyMigration(db, sql[file]!);
  await db.prepare("INSERT INTO mw_workspaces (id, name, owner_id) VALUES (?, 'Shop', 'owner')").bind(WS).run();
  for (const [user, role] of [
    ["owner", "owner"],
    ["ada", "admin"],
    ["mel", "member"],
    ["max", "member"],
  ])
    await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES (?, ?, ?)").bind(WS, user, role).run();
});

for (const gateway of [false, true]) {
  describe(`checkout ${gateway ? "with" : "without"} a payment gateway`, () => {
    it("every member starts a payment and reads the session they started; another member does not", async () => {
      const call = appWith({ gateway });
      const started = await call("POST", "/checkout/sessions", "mel", ORDER);
      expect(started.status).toBe(201);
      const path = `/checkout/sessions/${started.json.session.id}`;
      const own = await call("GET", path, "mel");
      expect(own.status).toBe(200);
      expect(own.json).toEqual(started.json);
      const other = await call("GET", path, "max");
      expect(other.status).toBe(403);
      expect(other.json).toMatchObject(DENIED("sessions.read"));
      // The same answer for an id that does not exist.
      expect(await call("GET", "/checkout/sessions/cs_none", "max")).toEqual(other);
    });

    it("owners and admins read every session, with the stored provider reference and line items", async () => {
      const call = appWith({ gateway });
      const { session } = (await call("POST", "/checkout/sessions", "mel", ORDER)).json;
      for (const user of ["owner", "ada"]) {
        const read = await call("GET", `/checkout/sessions/${session.id}`, user);
        expect(read.status).toBe(200);
        expect(read.json.session).toEqual({
          ...session,
          provider_ref: gateway ? `ref_${session.id}` : null,
          line_items_json: gateway ? JSON.stringify(ORDER.lineItems) : null,
        });
      }
      expect((await call("GET", "/checkout/sessions/cs_none", "ada")).status).toBe(404);
    });
  });
}

it("members read no invoice, not even of a session they started; owners and admins get the documented fields", async () => {
  const call = appWith();
  const { session } = (await call("POST", "/checkout/sessions", "mel", ORDER)).json;
  const id = await invoiceFor(session.id);
  for (const path of ["/checkout/invoices", `/checkout/invoices/${id}`, "/checkout/invoices/inv_none"]) {
    const refused = await call("GET", path, "mel");
    expect(refused.status).toBe(403);
    expect(refused.json).toMatchObject(DENIED("invoices.read"));
  }
  const invoice = {
    id,
    session_id: session.id,
    workspace_id: WS,
    invoice_number: "INV-1",
    subtotal_cents: 5000,
    tax_cents: 0,
    total_cents: 5000,
    currency: "usd",
    status: "paid",
    billing_details: { name: "Shop" },
    line_items: ORDER.lineItems,
    created_at: expect.any(String),
  };
  for (const user of ["owner", "ada"]) {
    expect((await call("GET", "/checkout/invoices", user)).json).toEqual({ invoices: [invoice] });
    expect((await call("GET", `/checkout/invoices/${id}`, user)).json).toEqual({ invoice });
    expect((await call("GET", "/checkout/invoices/inv_none", user)).status).toBe(404);
  }
});

it("a member whose custom role holds the permission reads invoices and sessions; each grant covers its own", async () => {
  const call = appWith({ rbac: true });
  const { session } = (await call("POST", "/checkout/sessions", "owner", ORDER)).json;
  const id = await invoiceFor(session.id);
  const rbac = new RbacService(db);
  const give = async (user: string, resource: string) => {
    const role = (await rbac.createRole(WS, `Reads ${resource}`, [{ resource: `checkout-gateway/${resource}`, action: "read" }])) as any;
    expect(await rbac.assignRole(WS, user, role.role.id)).toBe(true);
  };
  await give("mel", "invoices");
  await give("max", "sessions");
  const statuses = async (user: string, headers?: Record<string, string>) => [
    (await call("GET", "/checkout/invoices", user, undefined, headers)).status,
    (await call("GET", `/checkout/invoices/${id}`, user, undefined, headers)).status,
    (await call("GET", `/checkout/sessions/${session.id}`, user, undefined, headers)).status,
  ];
  expect(await statuses("mel")).toEqual([200, 200, 403]);
  expect(await statuses("max")).toEqual([403, 403, 200]);
  // An API key has the role it was made with, and a grant never counts for it.
  expect(await statuses("mel", { "x-key-role": "member" })).toEqual([403, 403, 403]);
  expect(await statuses("mel", { "x-key-role": "admin" })).toEqual([200, 200, 200]);
});

it("an API key starts a payment and reads back that session, and a caller without a known role gets nothing", async () => {
  const call = appWith();
  const key = { "x-key-role": "member" };
  const { session } = (await call("POST", "/checkout/sessions", "apikey:k1", ORDER, key)).json;
  expect((await call("GET", `/checkout/sessions/${session.id}`, "apikey:k1", undefined, key)).status).toBe(200);
  expect((await call("GET", `/checkout/sessions/${session.id}`, "apikey:k2", undefined, key)).status).toBe(403);
  const byPerson = (await call("POST", "/checkout/sessions", "mel", ORDER)).json.session.id;
  expect((await call("GET", `/checkout/sessions/${byPerson}`, "apikey:k1", undefined, key)).status).toBe(403);
  const odd = { "x-key-role": "guest" };
  expect((await call("POST", "/checkout/sessions", "apikey:k3", ORDER, odd)).json).toMatchObject(DENIED("sessions.create"));
  expect((await call("GET", "/checkout/invoices", "apikey:k3", undefined, odd)).status).toBe(403);
});

it("a session from before the starter was kept is read with the permission only", async () => {
  const call = appWith();
  const { session } = (await call("POST", "/checkout/sessions", "mel", ORDER)).json;
  await db.prepare("UPDATE pay_checkout_sessions SET customer_id = NULL").run();
  expect((await call("GET", `/checkout/sessions/${session.id}`, "mel")).status).toBe(403);
  expect((await call("GET", `/checkout/sessions/${session.id}`, "ada")).status).toBe(200);
});

it("without a gateway, somebody with a user id too long to keep still starts a payment", async () => {
  const call = appWith();
  const long = "u".repeat(201);
  await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES (?, ?, 'member')").bind(WS, long).run();
  const started = await call("POST", "/checkout/sessions", long, ORDER);
  expect(started.status).toBe(201);
  expect(started.json.session.customer_id).toBeNull();
  expect((await call("GET", `/checkout/sessions/${started.json.session.id}`, "ada")).status).toBe(200);
});
