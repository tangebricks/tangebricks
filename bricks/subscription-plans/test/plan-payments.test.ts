// Story 3.7: a paid plan change, and its credit refill, happen only after a verified payment. A checkout records a
// pending plan order for the plan's price; only the provider's signed webhook, whose order re-fetched from the provider
// matches the stored one and the plan's price, switches the plan and grants its credits, once. Runs against the real
// migrations of this brick, credit-wallet (its real walletCharger) and the multi-workspace registry, with credit-wallet's
// fake gateway (test only; nothing in src imports credit-wallet).
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotConfiguredError, applyMigration } from "@tangebricks/sdk";
import type { D1Like, PaymentGateway } from "@tangebricks/sdk";
import { createFakeGateway, walletCharger } from "@tangebricks/credit-wallet";
import mwMigration from "../../multi-workspace/migrations/0001_multi_workspace.sql?raw";
import wallet0001 from "../../credit-wallet/migrations/0001_credit_wallet.sql?raw";
import wallet0002 from "../../credit-wallet/migrations/0002_workspace_scoped_idempotency.sql?raw";
import wallet0003 from "../../credit-wallet/migrations/0003_order_currency.sql?raw";
import wallet0004 from "../../credit-wallet/migrations/0004_milli_credits.sql?raw";
import wallet0005 from "../../credit-wallet/migrations/0005_paid_credits.sql?raw";
import migration0001 from "../migrations/0001_subscription_plans.sql?raw";
import migration0002 from "../migrations/0002_plan_credits.sql?raw";
import migration0003 from "../migrations/0003_plan_orders.sql?raw";
import migration0004 from "../migrations/0004_past_due.sql?raw";
import migration0005 from "../migrations/0005_provider_subscription_starts.sql?raw";
import migration0006 from "../migrations/0006_provider_subscription_ends.sql?raw";
import migration0007 from "../migrations/0007_plan_order_offer.sql?raw";
import manifest from "../brick.manifest.json" with { type: "json" };
import {
  CHECKOUT_PENDING_MS,
  PLAN_CREDIT_RETRY_DELAY_MS,
  hasPendingCheckout,
  PLAN_CATALOG_PATTERN,
  PLAN_ORDER_ID,
  PlanService,
  requireFeature,
  confirmPlanOrder,
  createPlanRoutes,
  paidPeriodEnd,
  paidPlanCreditKey,
  paidPlanMarkKey,
  parsePlanCatalog,
  runPlanCreditSweep,
  writePlanCatalog,
} from "../src/index.ts";
import type { PlanAuditRecorder, PlanCreditsConfig, PlanRouteOptions } from "../src/index.ts";
import type { PlanEnv } from "../src/middleware.ts";

const db = env.DB as D1Like;
const WS = "ws_pay_alpha";
const WS_OTHER = "ws_pay_beta";
const OWNER = "owner-pay";
const PLAN_CREDITS = "free:100,pro:1000";
const CATALOG = "free:0:month,pro:100:month";

async function reset(): Promise<void> {
  for (const t of [
    "sub_plan_orders",
    "sub_subscriptions",
    "sub_provider_links",
    "sub_plans",
    "credit_ledger",
    "credit_orders",
    "credit_wallets",
    "credit_action_costs",
    "credit_paid_marks",
    "mw_invites",
    "mw_members",
    "mw_workspaces",
  ]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  for (const sql of [
    mwMigration,
    wallet0001,
    wallet0002,
    wallet0003,
    wallet0004,
    wallet0005,
    migration0001,
    migration0002,
    migration0003,
    migration0004,
    migration0005,
    migration0006,
    migration0007,
  ])
    await applyMigration(db, sql);
  for (const id of [WS, WS_OTHER]) {
    await db.prepare("INSERT INTO mw_workspaces (id, name, owner_id) VALUES (?, ?, ?)").bind(id, `Workspace ${id}`, OWNER).run();
    await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES (?, ?, 'owner')").bind(id, OWNER).run();
  }
}

beforeEach(async () => {
  expect.hasAssertions();
  await reset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const credits: PlanCreditsConfig = { charger: walletCharger, planCredits: PLAN_CREDITS };
const balance = (ws: string) => walletCharger.balanceMilli(db, ws);
const ledgerKeys = async (ws: string) =>
  (await db.prepare("SELECT idempotency_key FROM credit_ledger WHERE workspace_id = ? ORDER BY rowid").bind(ws).all<{ idempotency_key: string }>()).results.map(
    (r) => r.idempotency_key,
  );
const subscription = (ws: string) =>
  db
    .prepare("SELECT plan_id, status, current_period_end, cancel_at_period_end FROM sub_subscriptions WHERE workspace_id = ?")
    .bind(ws)
    .first<{ plan_id: string; status: string; current_period_end: string; cancel_at_period_end: number }>();
const orderRow = (orderId: string) =>
  db
    .prepare("SELECT workspace_id, plan_id, amount_minor, currency, status, refilled, user_id FROM sub_plan_orders WHERE order_id = ?")
    .bind(orderId)
    .first<{ workspace_id: string; plan_id: string; amount_minor: number; currency: string; status: string; refilled: number; user_id: string }>();

/** An audit recorder that keeps one row per dedupe key, as audit-trail's does. */
function memoryAudit(): PlanAuditRecorder & { rows: Array<{ workspaceId: string; action: string; dedupeKey?: string }> } {
  const rows: Array<{ workspaceId: string; action: string; dedupeKey?: string }> = [];
  return {
    rows,
    async record(_db, workspaceId, entry, options) {
      if (options?.dedupeKey && rows.some((r) => r.workspaceId === workspaceId && r.dedupeKey === options.dedupeKey)) return {};
      rows.push({ workspaceId, action: entry.action, ...(options?.dedupeKey ? { dedupeKey: options.dedupeKey } : {}) });
      return {};
    },
  };
}

/** The routes behind a stand-in for the workspace guard; `role` null means nobody is signed in. */
function appWith(options: PlanRouteOptions, who: { ws?: string; role?: string | null; user?: string } = {}) {
  const app = new Hono<PlanEnv>();
  const role = who.role === undefined ? "owner" : who.role;
  app.use("/api/subscriptions/*", async (c, next) => {
    if (role) {
      const ws = who.ws ?? WS;
      const user = who.user ?? OWNER;
      c.set("user", { uid: user });
      c.set("workspace", { id: ws, role });
      c.set("ctx", Object.freeze({ userId: user, workspaceId: ws, role }));
    }
    await next();
  });
  app.route("/api", createPlanRoutes({ defaultTier: "free", creditPeriod: "month", ...options }));
  return app;
}

function paidApp(gateway: PaymentGateway, extra: Partial<PlanRouteOptions> = {}, who: Parameters<typeof appWith>[1] = {}) {
  return appWith({ planCredits: PLAN_CREDITS, charger: walletCharger, planCatalog: CATALOG, gateway, currency: "INR", ...extra }, who);
}

const json = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const call = async (app: Hono<PlanEnv>, path: string, init?: RequestInit): Promise<Response> =>
  app.fetch(new Request(`https://app.example.com${path}`, init), { DB: db });
const checkout = (app: Hono<PlanEnv>, body: unknown = { planId: "pro" }) => call(app, "/api/subscriptions/checkout", json(body));
const webhook = (app: Hono<PlanEnv>, hook: { body: string; headers: Headers }) =>
  call(app, "/api/plans/webhook", { method: "POST", headers: hook.headers, body: hook.body });

async function startCheckout(app: Hono<PlanEnv>): Promise<string> {
  const res = await checkout(app);
  expect(res.status).toBe(201);
  const body = (await res.json()) as { order_id: string; payment_session_id: string; order: { status: string; amountMinor: number; currency: string } };
  expect(body.order).toMatchObject({ status: "pending", amountMinor: 100, currency: "INR" });
  expect(body.payment_session_id).toBe(`session_${body.order_id}`);
  expect(body.order_id).toMatch(PLAN_ORDER_ID);
  return body.order_id;
}

describe("the planCatalog setting", () => {
  it("parses plan:price:interval entries (first wins) and refuses anything else with the format", () => {
    expect(parsePlanCatalog("free:0:month,pro:100:month,pro:5:year,team:250000:one_time")).toEqual([
      { id: "free", name: "Free", priceCents: 0, billingInterval: "month" },
      { id: "pro", name: "Pro", priceCents: 100, billingInterval: "month" },
      { id: "team", name: "Team", priceCents: 250000, billingInterval: "one_time" },
    ]);
    expect(parsePlanCatalog("")).toEqual([]);
    expect(parsePlanCatalog(undefined)).toEqual([]);
    for (const bad of ["pro", "pro:100", "pro:100:week", "Pro:1:month", "pro:-1:month", "pro:1.5:month", "pro:1:month,", "pro:1234567890:month"]) {
      expect(PLAN_CATALOG_PATTERN.test(bad), bad).toBe(false);
      expect(() => parsePlanCatalog(bad), bad).toThrow(/plan:price:interval/);
    }
    expect(() => createPlanRoutes({ planCatalog: "nope" })).toThrow(RangeError);
  });

  it("declared plans exist with their configured price on the first request; their name and features are kept; POST /plans cannot reprice them", async () => {
    await new PlanService(db).createPlan("pro", "Pro Max", 9900, "year", { deep_ai: true });
    const app = appWith({ planCatalog: CATALOG });
    const plans = (await (await call(app, "/api/plans")).json()) as {
      plans: Array<{ id: string; name: string; price_cents: number; billing_interval: string; features: object }>;
    };
    expect(plans.plans).toEqual([
      expect.objectContaining({ id: "free", name: "Free", price_cents: 0, billing_interval: "month" }),
      expect.objectContaining({ id: "pro", name: "Pro Max", price_cents: 100, billing_interval: "month", features: { deep_ai: true } }),
    ]);
    // An operator (PX_PLATFORM_OPERATORS) still cannot change a declared plan; an undeclared one is theirs.
    const operatorApp = new Hono<PlanEnv>();
    operatorApp.use("*", async (c, next) => {
      c.set("user", { uid: "op-1" });
      await next();
    });
    operatorApp.route("/api", createPlanRoutes({ planCatalog: CATALOG }));
    const write = (id: string) =>
      operatorApp.fetch(new Request("https://app.example.com/api/plans", json({ id, name: "X", priceCents: 1, billingInterval: "month" })), {
        DB: db,
        PX_PLATFORM_OPERATORS: "op-1",
      });
    const refused = await write(" PRO ");
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("PLAN_CONFIGURED");
    expect((await write("team")).status).toBe(201);
    expect((await new PlanService(db).getPlan("pro"))?.price_cents).toBe(100);
  });

  it("writes once per routes instance and database, and tries again after a failed write", async () => {
    const app = appWith({ planCatalog: CATALOG });
    await call(app, "/api/plans");
    // An operator-side change after the first write is not reverted by every request (one write per isolate).
    await db.prepare("UPDATE sub_plans SET price_cents = 7 WHERE id = 'pro'").run();
    await call(app, "/api/plans");
    expect((await new PlanService(db).getPlan("pro"))?.price_cents).toBe(7);
    // A fresh instance (a new isolate) writes the configured price again.
    await call(appWith({ planCatalog: CATALOG }), "/api/plans");
    expect((await new PlanService(db).getPlan("pro"))?.price_cents).toBe(100);
    // A failed write is retried by the next request.
    const failing = appWith({ planCatalog: CATALOG });
    await db.prepare("DROP TABLE sub_subscriptions").run();
    await db.prepare("DROP TABLE sub_plans").run();
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await call(failing, "/api/plans")).status).toBe(500);
    await applyMigration(db, migration0001);
    await applyMigration(db, migration0002);
    expect((await call(failing, "/api/plans")).status).toBe(200);
    expect((await new PlanService(db).getPlan("pro"))?.price_cents).toBe(100);
    await writePlanCatalog(db, []); // nothing declared: nothing written
  });
});

describe("a paid upgrade waits for the verified webhook (story 3.7)", () => {
  it("a new workspace on the free plan gets 100 credits once; an upgrade started but not paid changes nothing", async () => {
    const gateway = createFakeGateway();
    const app = paidApp(gateway);
    for (let i = 0; i < 3; i += 1) expect((await call(app, "/api/subscriptions/current")).status).toBe(200);
    expect(await balance(WS)).toBe(100_000);
    const orderId = await startCheckout(app);
    expect(await orderRow(orderId)).toMatchObject({ workspace_id: WS, plan_id: "pro", amount_minor: 100, currency: "INR", status: "pending", user_id: OWNER });
    // The order stays pending at the provider: the plan and the balance are unchanged.
    expect((await subscription(WS))?.plan_id).toBe("free");
    // A webhook that arrives before the provider shows the order paid is not 2xx, so the provider retries it.
    const notPaid = await webhook(app, await gateway.signWebhook(orderId));
    expect(notPaid.status).toBe(409);
    expect(await notPaid.json()).toMatchObject({ error: { code: "PAYMENT_NOT_CONFIRMED" }, status: "ACTIVE" });
    expect((await orderRow(orderId))?.status).toBe("pending");
    expect((await subscription(WS))?.plan_id).toBe("free");
    expect(await balance(WS)).toBe(100_000);
    expect(await ledgerKeys(WS)).toEqual(["plan-credits:free:0"]);
    // Story 6.9: free-plan credits and an unpaid checkout do not make the workspace one that has paid.
    expect(await walletCharger.hasPaid(db, WS)).toBe(false);
  });

  it("forged and unsigned webhooks are 401 and change nothing, before and after the payment", async () => {
    const gateway = createFakeGateway();
    const app = paidApp(gateway);
    const orderId = await startCheckout(app);
    gateway.setOrder(orderId, { status: "PAID" });
    const signed = await gateway.signWebhook(orderId);
    const forgedHeaders = new Headers(signed.headers);
    forgedHeaders.set("x-fake-signature", "0".repeat(64));
    const unsignedHeaders = new Headers({ "content-type": "application/json" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await webhook(app, { body: signed.body, headers: forgedHeaders })).status).toBe(401);
    expect((await webhook(app, { body: signed.body, headers: unsignedHeaders })).status).toBe(401);
    // A body changed after signing is forged too.
    expect((await webhook(app, { body: signed.body.replace("}", ',"x":1}'), headers: signed.headers })).status).toBe(401);
    // Another fake's signature (another key) is forged.
    expect((await webhook(app, await createFakeGateway().signWebhook(orderId))).status).toBe(401);
    expect(warn).toHaveBeenCalledWith("subscription-plans: payment webhook refused: missing, forged or stale signature");
    expect((await subscription(WS))?.plan_id).toBe("free");
    expect((await orderRow(orderId))?.status).toBe("pending");
    expect(await ledgerKeys(WS)).toEqual(["plan-credits:free:0"]);
  });

  it("the verified webhook switches the plan and refills its credits once; replayed and concurrent deliveries change nothing", async () => {
    const gateway = createFakeGateway();
    const audit = memoryAudit();
    const app = paidApp(gateway, { auditRecorder: audit });
    await call(app, "/api/subscriptions/current");
    const orderId = await startCheckout(app);
    gateway.setOrder(orderId, { status: "PAID" });
    const hook = await gateway.signWebhook(orderId);
    const before = Date.now();
    const first = await webhook(app, hook);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ received: true, status: "applied", planId: "pro", refill: "granted" });
    const sub = await subscription(WS);
    expect(sub).toMatchObject({ plan_id: "pro", status: "active", cancel_at_period_end: 0 });
    // One calendar month of paid period, from the payment.
    const end = Date.parse(sub!.current_period_end);
    expect(end).toBeGreaterThan(before + 27 * 86_400_000);
    expect(end).toBeLessThan(Date.now() + 32 * 86_400_000);
    expect(await balance(WS)).toBe(1_100_000);
    expect(await ledgerKeys(WS)).toEqual(["plan-credits:free:0", paidPlanCreditKey("pro", orderId)]);
    expect(await orderRow(orderId)).toMatchObject({ status: "applied", refilled: 1 });
    // Story 6.9: the refill a verified payment bought is marked paid; the free period's grant is not.
    expect(await walletCharger.hasPaid(db, WS)).toBe(true);
    expect(await walletCharger.hasPaid(db, WS_OTHER)).toBe(false);
    const flags = await db.prepare("SELECT idempotency_key, paid FROM credit_ledger WHERE workspace_id = ? ORDER BY rowid").bind(WS).all();
    expect(flags.results).toEqual([
      { idempotency_key: "plan-credits:free:0", paid: 0 },
      { idempotency_key: paidPlanCreditKey("pro", orderId), paid: 1 },
    ]);

    const replays = await Promise.all(Array.from({ length: 5 }, () => webhook(app, hook)));
    for (const res of replays) {
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ received: true, status: "already_processed" });
    }
    // Reads, the change route and the sweep add nothing for a priced plan either.
    await call(app, "/api/subscriptions/current");
    await runPlanCreditSweep({ env: { DB: db }, options: { ...credits, auditRecorder: audit } });
    expect(await balance(WS)).toBe(1_100_000);
    expect(await ledgerKeys(WS)).toEqual(["plan-credits:free:0", paidPlanCreditKey("pro", orderId)]);
    expect(audit.rows.map((r) => r.action)).toEqual(["subscription.plan_credits_granted", "subscription.plan_upgraded", "subscription.plan_credits_granted"]);
  });

  it("a renewal of the plan held extends the period from its end; a second checkout while one is pending is 409 until it expires", async () => {
    const gateway = createFakeGateway();
    const app = paidApp(gateway);
    const first = await startCheckout(app);
    // A second checkout for the same plan while the first waits for its payment.
    const blocked = await checkout(app);
    expect(blocked.status).toBe(409);
    expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe("CHECKOUT_PENDING");
    gateway.setOrder(first, { status: "PAID" });
    await webhook(app, await gateway.signWebhook(first));
    const firstEnd = (await subscription(WS))!.current_period_end;
    // Renewing the plan the workspace holds is allowed, and the new period starts where the paid one ends.
    const renewal = await startCheckout(app);
    gateway.setOrder(renewal, { status: "PAID" });
    expect(await (await webhook(app, await gateway.signWebhook(renewal))).json()).toMatchObject({ status: "applied" });
    expect((await subscription(WS))!.current_period_end).toBe(paidPeriodEnd(Date.parse(firstEnd), "month"));
    expect(await ledgerKeys(WS)).toEqual(["plan-credits:free:0", paidPlanCreditKey("pro", first), paidPlanCreditKey("pro", renewal)]);
    // A pending checkout older than CHECKOUT_PENDING_MS no longer blocks a new one (it can still be applied if paid).
    const stale = await startCheckout(app);
    await db.prepare("UPDATE sub_plan_orders SET created_at = datetime('now', '-31 minutes') WHERE order_id = ?").bind(stale).run();
    expect(await hasPendingCheckout(db, WS, "pro")).toBe(false);
    expect(await hasPendingCheckout(db, WS, "pro", Date.now() - CHECKOUT_PENDING_MS - 60_000)).toBe(true);
    const fresh = await startCheckout(app);
    gateway.setOrder(stale, { status: "PAID" });
    expect(await (await webhook(app, await gateway.signWebhook(stale))).json()).toMatchObject({ status: "applied" });
    expect((await orderRow(fresh))?.status).toBe("pending");
  });

  it("a renewal after the paid period ended starts from now", async () => {
    const gateway = createFakeGateway();
    const app = paidApp(gateway);
    const first = await startCheckout(app);
    gateway.setOrder(first, { status: "PAID" });
    await webhook(app, await gateway.signWebhook(first));
    const second = await startCheckout(app);
    gateway.setOrder(second, { status: "PAID" });
    // The paid period ends before the renewal is paid (the row has not been read since, so it is still on pro).
    await db
      .prepare("UPDATE sub_subscriptions SET current_period_end = ? WHERE workspace_id = ?")
      .bind(new Date(Date.now() - 1000).toISOString(), WS)
      .run();
    const before = Date.now();
    await webhook(app, await gateway.signWebhook(second));
    const end = Date.parse((await subscription(WS))!.current_period_end);
    expect(end).toBeGreaterThanOrEqual(Date.parse(paidPeriodEnd(before, "month")));
    expect(end).toBeLessThanOrEqual(Date.parse(paidPeriodEnd(Date.now(), "month")));
  });

  it("concurrent first deliveries of a paid order apply it exactly once", async () => {
    const gateway = createFakeGateway();
    const app = paidApp(gateway);
    const orderId = await startCheckout(app);
    gateway.setOrder(orderId, { status: "PAID" });
    const results = await Promise.all(Array.from({ length: 6 }, () => confirmPlanOrder(db, gateway, orderId, { credits })));
    expect(results.filter((r) => r.status === "applied")).toHaveLength(1);
    expect(results.filter((r) => r.status === "already_processed")).toHaveLength(5);
    expect(await ledgerKeys(WS)).toEqual(["plan-credits:free:0", paidPlanCreditKey("pro", orderId)]);
    expect(await balance(WS)).toBe(1_100_000);
  });

  it("a paid amount, currency or customer that differs from the stored order is refused once (200, terminal mismatch, audited) and changes nothing", async () => {
    for (const change of [
      { amountMinor: 99 },
      { amountMinor: 10_000 },
      { currency: "USD" },
      { customerId: "someone-else" },
      { orderId: "plan_000000000000000000000000" },
    ]) {
      await reset();
      const gateway = createFakeGateway();
      const audit = memoryAudit();
      const app = paidApp(gateway, { auditRecorder: audit });
      const orderId = await startCheckout(app);
      gateway.setOrder(orderId, { status: "PAID", ...change });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const hook = await gateway.signWebhook(orderId);
      for (let i = 0; i < 2; i += 1) {
        const res = await webhook(app, hook);
        expect(res.status, JSON.stringify(change)).toBe(200);
        expect(await res.json()).toEqual({ received: true, status: "verification_mismatch" });
      }
      expect(warn.mock.calls.flat().join(" ")).not.toMatch(/someone-else|USD|10000/);
      expect((await subscription(WS))?.plan_id).toBe("free");
      expect((await orderRow(orderId))?.status).toBe("mismatch");
      expect(audit.rows.filter((r) => r.action === "subscription.plan_payment_mismatch")).toHaveLength(1);
      expect(await ledgerKeys(WS)).toEqual(["plan-credits:free:0"]);
      // Even once the provider's order is fixed, a mismatched order is never applied.
      gateway.setOrder(orderId, { status: "PAID", amountMinor: 100, currency: "INR", customerId: OWNER, orderId });
      expect(await confirmPlanOrder(db, gateway, orderId, { credits })).toMatchObject({ status: "verification_mismatch", field: "recorded" });
      expect((await subscription(WS))?.plan_id).toBe("free");
      warn.mockRestore();
    }
  });

  it("an order whose plan was repriced since checkout is applied at its stored price (what the provider charged); a removed plan is a terminal mismatch", async () => {
    const gateway = createFakeGateway();
    const app = paidApp(gateway);
    const orderId = await startCheckout(app);
    gateway.setOrder(orderId, { status: "PAID" });
    await db.prepare("UPDATE sub_plans SET price_cents = 500 WHERE id = 'pro'").run();
    expect(await (await webhook(app, await gateway.signWebhook(orderId))).json()).toMatchObject({ status: "applied" });
    expect((await subscription(WS))?.plan_id).toBe("pro");

    await reset();
    const fresh = paidApp(gateway);
    const second = await startCheckout(fresh);
    gateway.setOrder(second, { status: "PAID" });
    await db.prepare("UPDATE sub_plan_orders SET plan_id = 'gone' WHERE order_id = ?").bind(second).run();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await (await webhook(fresh, await gateway.signWebhook(second))).json()).toEqual({ received: true, status: "verification_mismatch" });
    expect(await orderRow(second)).toMatchObject({ status: "mismatch" });
    expect((await subscription(WS))?.plan_id).toBe("free");
  });

  it("a direct paid-plan change through the API is refused (402) with nothing granted; the client has no verify path", async () => {
    const gateway = createFakeGateway();
    const app = paidApp(gateway);
    const orderId = await startCheckout(app);
    gateway.setOrder(orderId, { status: "PAID" });
    const res = await call(app, "/api/subscriptions/change", json({ planId: "pro" }));
    expect(res.status).toBe(402);
    expect(((await res.json()) as { error: { code: string; message: string } }).error.message).toMatch(/POST \/subscriptions\/checkout/);
    for (const path of ["/api/subscriptions/verify", "/api/plans/verify", `/api/subscriptions/checkout/${orderId}`]) {
      expect((await call(app, path, json({ order_id: orderId }))).status).toBe(404);
    }
    expect((await subscription(WS))?.plan_id).toBe("free");
    expect(await ledgerKeys(WS)).toEqual(["plan-credits:free:0"]);
  });

  it("an upgrade for a workspace with no subscription row creates it on the paid plan; the next read keeps it", async () => {
    const gateway = createFakeGateway();
    const app = paidApp(gateway, { planCredits: "pro:1000" });
    // The checkout's own entitlement read provisions the default tier first; remove it to model the race.
    const orderId = await startCheckout(app);
    await db.prepare("DELETE FROM sub_subscriptions WHERE workspace_id = ?").bind(WS).run();
    gateway.setOrder(orderId, { status: "PAID" });
    expect((await webhook(app, await gateway.signWebhook(orderId))).status).toBe(200);
    expect((await subscription(WS))?.plan_id).toBe("pro");
    expect((await new PlanService(db, "free", { charger: walletCharger, planCredits: "pro:1000" }).getSubscription(WS)).plan_id).toBe("pro");
    expect(await balance(WS)).toBe(1_000_000);
  });

  it("a refill that cannot land yet (no wallet can be opened) is retried by a replayed webhook or the sweep, once", async () => {
    const gateway = createFakeGateway();
    const app = paidApp(gateway, {}, { ws: "ws_not_registered" });
    const orderId = await startCheckout(app);
    gateway.setOrder(orderId, { status: "PAID" });
    const res = await webhook(app, await gateway.signWebhook(orderId));
    expect(await res.json()).toEqual({ received: true, status: "applied", planId: "pro", refill: "failed" });
    expect((await subscription("ws_not_registered"))?.plan_id).toBe("pro");
    expect(await orderRow(orderId)).toMatchObject({ status: "applied", refilled: 0 });
    // Still not grantable: a replay and a sweep leave it waiting.
    expect(await confirmPlanOrder(db, gateway, orderId, { credits })).toEqual({ status: "already_processed", refill: "failed" });
    const sweepAt = (ms: number) => runPlanCreditSweep({ controller: { scheduledTime: ms }, env: { DB: db }, options: credits });
    expect((await sweepAt(Date.now() + PLAN_CREDIT_RETRY_DELAY_MS + 60_000)).refills).toBe(0);
    // The workspace becomes live: the sweep waits out the retry delay, then grants the paid period once.
    await db.prepare("INSERT INTO mw_workspaces (id, name, owner_id) VALUES ('ws_not_registered', 'Late', ?)").bind(OWNER).run();
    expect((await sweepAt(Date.now())).refills).toBe(0);
    expect((await sweepAt(Date.now() + 3 * PLAN_CREDIT_RETRY_DELAY_MS)).refills).toBe(1);
    expect((await sweepAt(Date.now() + 4 * PLAN_CREDIT_RETRY_DELAY_MS)).refills).toBe(0);
    expect(await confirmPlanOrder(db, gateway, orderId, { credits })).toEqual({ status: "already_processed" });
    expect(await balance("ws_not_registered")).toBe(1_000_000);
    expect(await ledgerKeys("ws_not_registered")).toEqual([paidPlanCreditKey("pro", orderId)]);
  });

  it("a replayed webhook retries a refill whose grant failed, once it can land", async () => {
    const gateway = createFakeGateway();
    const app = paidApp(gateway, {}, { ws: "ws_late_wallet" });
    const orderId = await startCheckout(app);
    gateway.setOrder(orderId, { status: "PAID" });
    await webhook(app, await gateway.signWebhook(orderId));
    await db.prepare("INSERT INTO mw_workspaces (id, name, owner_id) VALUES ('ws_late_wallet', 'Late', ?)").bind(OWNER).run();
    expect(await confirmPlanOrder(db, gateway, orderId, { credits })).toEqual({ status: "already_processed", refill: "granted" });
    expect(await confirmPlanOrder(db, gateway, orderId, { credits })).toEqual({ status: "already_processed" });
    expect(await ledgerKeys("ws_late_wallet")).toEqual([paidPlanCreditKey("pro", orderId)]);
  });

  it("a plan with no credits, or credits off, switches the plan and marks the order refilled with nothing granted", async () => {
    const gateway = createFakeGateway();
    const app = paidApp(gateway, { planCredits: "free:100" });
    const orderId = await startCheckout(app);
    gateway.setOrder(orderId, { status: "PAID" });
    expect(await (await webhook(app, await gateway.signWebhook(orderId))).json()).toEqual({ received: true, status: "applied", planId: "pro", refill: "none" });
    expect(await orderRow(orderId)).toMatchObject({ status: "applied", refilled: 1 });
    expect(await ledgerKeys(WS)).toEqual(["plan-credits:free:0"]);
    // Story 6.9 (review M1): no credits, but a verified payment: the workspace has paid (a mark, no ledger row).
    expect(await walletCharger.hasPaid(db, WS)).toBe(true);
    expect(await walletCharger.hasPaid(db, WS_OTHER)).toBe(false);
    const marks = await db.prepare("SELECT workspace_id, mark_key FROM credit_paid_marks").all();
    expect(marks.results).toEqual([{ workspace_id: WS, mark_key: paidPlanMarkKey(orderId) }]);
    // A replayed webhook adds nothing.
    expect(await (await webhook(app, await gateway.signWebhook(orderId))).json()).toEqual({ received: true, status: "already_processed" });
    expect((await db.prepare("SELECT COUNT(*) AS n FROM credit_paid_marks").first<{ n: number }>())!.n).toBe(1);

    await reset();
    const noCredits = appWith({ planCatalog: CATALOG, gateway, currency: "INR" });
    const second = await startCheckout(noCredits);
    gateway.setOrder(second, { status: "PAID" });
    expect(await (await webhook(noCredits, await gateway.signWebhook(second))).json()).toMatchObject({ status: "applied", refill: "none" });
    expect((await subscription(WS))?.plan_id).toBe("pro");
    expect(await ledgerKeys(WS)).toEqual([]);
  });

  it("a paid mark that cannot be written leaves the order unrefilled; the sweep retries it, once it can land", async () => {
    const gateway = createFakeGateway();
    let failMark = true;
    const charger = {
      ...walletCharger,
      markPaid: async (d: D1Like, ws: string, key: string) => {
        if (failMark) throw new Error("D1 unavailable");
        return walletCharger.markPaid(d, ws, key);
      },
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    const app = paidApp(gateway, { planCredits: "free:100", charger });
    const orderId = await startCheckout(app);
    gateway.setOrder(orderId, { status: "PAID" });
    expect(await (await webhook(app, await gateway.signWebhook(orderId))).json()).toMatchObject({ status: "applied", refill: "failed" });
    expect(await orderRow(orderId)).toMatchObject({ status: "applied", refilled: 0 });
    expect(await walletCharger.hasPaid(db, WS)).toBe(false);
    failMark = false;
    await runPlanCreditSweep({ env: { DB: db }, options: { charger, planCredits: "free:100" } });
    expect(await orderRow(orderId)).toMatchObject({ refilled: 1 });
    expect(await walletCharger.hasPaid(db, WS)).toBe(true);
  });

  it("a month ends on the same day next month, clamped to the month's last day; a year and a one-time plan buy a year and ten years", () => {
    const now = Date.parse("2026-01-31T10:00:00.000Z");
    expect(paidPeriodEnd(now, "month")).toBe("2026-02-28T10:00:00.000Z");
    expect(paidPeriodEnd(Date.parse("2028-01-31T10:00:00.000Z"), "month")).toBe("2028-02-29T10:00:00.000Z");
    expect(paidPeriodEnd(Date.parse("2026-12-31T23:00:00.000Z"), "month")).toBe("2027-01-31T23:00:00.000Z");
    expect(paidPeriodEnd(Date.parse("2026-03-15T00:00:00.000Z"), "month")).toBe("2026-04-15T00:00:00.000Z");
    expect(paidPeriodEnd(Date.parse("2028-02-29T00:00:00.000Z"), "year")).toBe("2029-02-28T00:00:00.000Z");
    expect(paidPeriodEnd(now, "year")).toBe("2027-01-31T10:00:00.000Z");
    expect(paidPeriodEnd(now, "one_time")).toBe(new Date(now + 3650 * 86_400_000).toISOString());
  });
});

describe("the plan webhook's other answers", () => {
  it("ignores an event naming no order, another brick's order and an unknown plan order (200)", async () => {
    const gateway = createFakeGateway();
    const app = paidApp(gateway);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const id of [null, "order_0123456789abcdef", "cs_0123456789abcdef0123456789abcdef", "plan_0123456789abcdef01234567"]) {
      const res = await webhook(app, await gateway.signWebhook(id));
      expect(res.status, String(id)).toBe(200);
      expect(await res.json()).toEqual({ received: true, status: "ignored" });
    }
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/unknown order \(order plan_0123456789abcdef01234567/));
  });

  it("answers 502 when the provider cannot be asked (so it retries), 413 for a body over 64 KiB, 503 without payments", async () => {
    const gateway = createFakeGateway();
    const app = paidApp(gateway);
    const orderId = await startCheckout(app);
    gateway.failFetches(true);
    expect((await webhook(app, await gateway.signWebhook(orderId))).status).toBe(502);
    gateway.failFetches(false);
    const big = "x".repeat(70_000);
    expect((await call(app, "/api/plans/webhook", { method: "POST", body: big })).status).toBe(413);
    for (const options of [{}, { gateway }, { currency: "INR" }, { gatewayResolver: () => gateway, currency: "INR" }]) {
      const res = await call(appWith(options), "/api/plans/webhook", { method: "POST", body: "{}" });
      expect(res.status).toBe(503);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("NOT_CONFIGURED");
    }
    expect((await subscription(WS))?.plan_id).toBe("free");
  });

  it("a verifier that fails is 503 when a secret is missing and 500 otherwise; a confirm that throws is 500", async () => {
    const throwing = (error: Error): PaymentGateway => ({
      ...createFakeGateway(),
      async verifyWebhook() {
        throw error;
      },
    });
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await call(paidApp(throwing(new NotConfiguredError("no secret"))), "/api/plans/webhook", { method: "POST", body: "{}" })).status).toBe(503);
    expect((await call(paidApp(throwing(new Error("boom"))), "/api/plans/webhook", { method: "POST", body: "{}" })).status).toBe(500);
    const gateway = createFakeGateway();
    const app = paidApp(gateway);
    const orderId = await startCheckout(app);
    gateway.setOrder(orderId, { status: "PAID" });
    const hook = await gateway.signWebhook(orderId);
    vi.spyOn(db, "batch").mockRejectedValueOnce(new Error("boom"));
    expect((await webhook(app, hook)).status).toBe(500);
    expect((await orderRow(orderId))?.status).toBe("pending");
    expect(errorLog.mock.calls.flat().join(" ")).not.toMatch(/boom/);
  });
});

describe("POST /subscriptions/checkout", () => {
  it("is for owners and admins of the verified workspace (401 signed out, 403 member), before the body is read", async () => {
    const gateway = createFakeGateway();
    expect((await checkout(paidApp(gateway, {}, { role: null }))).status).toBe(401);
    const member = await checkout(paidApp(gateway, {}, { role: "member" }));
    expect(member.status).toBe(403);
    expect(((await member.json()) as { error: { code: string } }).error.code).toBe("FORBIDDEN_PERMISSION");
    expect((await checkout(paidApp(gateway, {}, { role: "admin" }))).status).toBe(201);
    // A signed-in caller whose request reached the routes without the workspace context.
    const noContext = new Hono<PlanEnv>();
    noContext.use("*", async (c, next) => {
      c.set("user", { uid: OWNER });
      c.set("workspace", { id: WS, role: "owner" });
      await next();
    });
    noContext.route("/api", createPlanRoutes({ gateway, currency: "INR" }));
    expect([400, 403]).toContain((await checkout(noContext)).status);
  });

  it("refuses bad bodies, unknown and free plans, and answers 503 without payments; nothing reaches the provider", async () => {
    const gateway = createFakeGateway();
    const create = vi.spyOn(gateway, "createOrder");
    const app = paidApp(gateway);
    expect((await call(app, "/api/subscriptions/checkout", { method: "POST", headers: { "content-type": "application/json" }, body: "{nope" })).status).toBe(
      400,
    );
    for (const body of [{}, { planId: "" }, { planId: "pro", customerPhone: "12" }]) expect((await checkout(app, body)).status).toBe(400);
    const unknown = await checkout(app, { planId: "enterprise" });
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as { error: { code: string } }).error.code).toBe("PLAN_NOT_FOUND");
    const free = await checkout(app, { planId: "free" });
    expect(free.status).toBe(400);
    expect(((await free.json()) as { error: { code: string } }).error.code).toBe("PLAN_NOT_PRICED");
    expect((await checkout(appWith({ planCatalog: CATALOG, gateway }))).status).toBe(503); // no currency
    expect((await checkout(appWith({ planCatalog: CATALOG, currency: "INR" }))).status).toBe(503); // no gateway
    expect(create).not.toHaveBeenCalled();
    expect(await db.prepare("SELECT COUNT(*) AS n FROM sub_plan_orders").first<{ n: number }>()).toEqual({ n: 0 });
  });

  it("maps provider failures without leaking their text, and records no order", async () => {
    const failing = (error: unknown): PaymentGateway => ({
      ...createFakeGateway(),
      async createOrder() {
        throw error;
      },
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const outage = await checkout(paidApp(failing(new Error("provider said sk_secret_xyz"))));
    expect(outage.status).toBe(502);
    expect(await outage.text()).not.toMatch(/sk_secret_xyz/);
    expect(log.mock.calls.flat().join(" ")).not.toMatch(/sk_secret_xyz/);
    const phone = await checkout(paidApp(failing(Object.assign(new Error("phone"), { code: "CUSTOMER_DETAILS_REQUIRED" }))));
    expect(phone.status).toBe(400);
    expect(((await phone.json()) as { error: { code: string } }).error.code).toBe("CUSTOMER_DETAILS_REQUIRED");
    expect((await checkout(paidApp(failing(new NotConfiguredError("no key"))))).status).toBe(503);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM sub_plan_orders").first<{ n: number }>()).toEqual({ n: 0 });
  });

  it("logs both ids when the provider created an order this brick could not record", async () => {
    const gateway = createFakeGateway();
    const app = paidApp(gateway);
    await call(app, "/api/plans");
    await db.prepare("CREATE TRIGGER refuse_plan_orders BEFORE INSERT ON sub_plan_orders BEGIN SELECT RAISE(ABORT, 'refused'); END").run();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await checkout(app)).status).toBe(502);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/provider order created but not recorded \(order plan_[0-9a-f]{24}, provider ref ref_plan_/));
  });

  it("with a configured provider: the resolver gets this brick's webhook URL, its own Stripe secret name and the phone", async () => {
    const gateway = createFakeGateway();
    const seen: Array<Parameters<NonNullable<PlanRouteOptions["gatewayResolver"]>>[0]> = [];
    const resolver = (request: Parameters<NonNullable<PlanRouteOptions["gatewayResolver"]>>[0]) => {
      seen.push(request);
      if (request.provider === "missing") throw new NotConfiguredError("no key");
      return gateway;
    };
    const configured = (extra: Partial<PlanRouteOptions>) =>
      appWith({ planCatalog: CATALOG, currency: "INR", gatewayResolver: resolver, paymentProvider: "cashfree", paymentEnvironment: "sandbox", ...extra });
    expect((await checkout(configured({ publicOrigin: "https://plans.example.com" }), { planId: "pro", customerPhone: "9999999999" })).status).toBe(201);
    const clearOrders = () => db.prepare("DELETE FROM sub_plan_orders").run();
    await clearOrders();
    expect(seen[0]).toMatchObject({
      provider: "cashfree",
      environment: "sandbox",
      notifyUrl: "https://plans.example.com/api/plans/webhook",
      webhookSecretName: "PX_PLANS_WEBHOOK_SECRET",
      customerPhone: "9999999999",
    });
    // Without publicOrigin, the request's own host (always https).
    expect((await checkout(configured({}))).status).toBe(201);
    expect(seen[1]).toMatchObject({ notifyUrl: "https://app.example.com/api/plans/webhook" });
    expect(seen[1]).not.toHaveProperty("customerPhone");
    await clearOrders();
    // A host no provider can reach is refused before any order.
    const local = configured({});
    const res = await local.fetch(new Request("http://localhost:8787/api/subscriptions/checkout", json({ planId: "pro" })), { DB: db });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("NOTIFY_URL_UNAVAILABLE");
    expect((await checkout(configured({ paymentProvider: "missing" }))).status).toBe(503);
    // A webhook needs no reachable host: the resolver gets a placeholder that is never sent anywhere.
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const hook = await local.fetch(new Request("http://localhost:8787/api/plans/webhook", { method: "POST", body: "{}" }), { DB: db });
    expect(hook.status).toBe(401);
    expect(seen.at(-1)).toMatchObject({ notifyUrl: "https://notify-url.invalid/api/plans/webhook" });
    expect((await call(configured({ paymentProvider: "missing" }), "/api/plans/webhook", { method: "POST", body: "{}" })).status).toBe(503);
    // An empty provider is no provider at all.
    expect((await checkout(configured({ paymentProvider: " " }))).status).toBe(503);
  });
});

describe("priced plans get credits only with a verified payment", () => {
  it("a priced subscription reached without a payment (host code, an operator) is never granted on read or by the sweep", async () => {
    const service = new PlanService(db, "free", credits);
    await service.createPlan("pro", "Pro", 100, "month");
    await new PlanService(db).subscribe(WS, "pro"); // no credits config: host code placing the workspace on pro
    await service.getSubscription(WS);
    expect(await runPlanCreditSweep({ env: { DB: db }, options: credits })).toMatchObject({ scanned: 0, granted: 0 });
    expect(await ledgerKeys(WS)).toEqual([]);
    // A zero-priced plan is granted as before.
    await new PlanService(db).subscribe(WS_OTHER, "free");
    expect(await runPlanCreditSweep({ env: { DB: db }, options: credits })).toMatchObject({ scanned: 1, granted: 1 });
    expect(await ledgerKeys(WS_OTHER)).toEqual(["plan-credits:free:0"]);
  });

  it("a paid workspace switching to a cheaper priced plan keeps its period and gets no credits for it", async () => {
    const gateway = createFakeGateway();
    const app = paidApp(gateway, { planCatalog: "free:0:month,pro:100:month,lite:50:month", planCredits: "free:100,pro:1000,lite:400" });
    const orderId = await startCheckout(app);
    gateway.setOrder(orderId, { status: "PAID" });
    await webhook(app, await gateway.signWebhook(orderId));
    const paidEnd = (await subscription(WS))!.current_period_end;
    const res = await call(app, "/api/subscriptions/change", json({ planId: "lite" }));
    expect(res.status).toBe(200);
    expect(await subscription(WS)).toMatchObject({ plan_id: "lite", current_period_end: paidEnd });
    await runPlanCreditSweep({ env: { DB: db }, options: { ...credits, planCredits: "free:100,pro:1000,lite:400" } });
    expect(await ledgerKeys(WS)).toEqual(["plan-credits:free:0", paidPlanCreditKey("pro", orderId)]);
  });

  it("an audit recorder that fails never fails the grant", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken: PlanAuditRecorder = {
      async record() {
        throw new Error("audit table missing");
      },
    };
    await new PlanService(db, "free", { ...credits, auditRecorder: broken }).getSubscription(WS);
    expect(await balance(WS)).toBe(100_000);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("plan_audit_error"));
  });

  it("a sweep whose refill query fails still answers", async () => {
    await db.prepare("DROP TABLE sub_plan_orders").run();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await runPlanCreditSweep({ env: { DB: db }, options: credits })).toMatchObject({ refills: 0 });
    expect(error).toHaveBeenCalledWith(expect.stringContaining("plan_refill_sweep_error"));
  });
});

describe("a paid period ends (story 3.7 review)", () => {
  /** Pays for pro in WS through the routes and returns the order id. */
  async function paidPro(app: Hono<PlanEnv>, gateway: ReturnType<typeof createFakeGateway>): Promise<string> {
    const orderId = await startCheckout(app);
    gateway.setOrder(orderId, { status: "PAID" });
    expect(await (await webhook(app, await gateway.signWebhook(orderId))).json()).toMatchObject({ status: "applied" });
    return orderId;
  }
  /** Moves the clock past the paid period: the same as moving the period end into the past. */
  const endPeriod = () =>
    db
      .prepare("UPDATE sub_subscriptions SET current_period_end = ? WHERE workspace_id = ?")
      .bind(new Date(Date.now() - 1000).toISOString(), WS)
      .run();

  it("a lapsed priced plan is the default tier on every read (route, middleware, features, quotas), audited once; its credits stay", async () => {
    const gateway = createFakeGateway();
    const audit = memoryAudit();
    const app = paidApp(gateway, { auditRecorder: audit });
    const orderId = await paidPro(app, gateway);
    await db
      .prepare("UPDATE sub_plans SET features_json = ? WHERE id = 'pro'")
      .bind(JSON.stringify({ deep_ai: true, max_members: 10 }))
      .run();
    const service = new PlanService(db, "free", credits);
    expect(await service.hasFeature(WS, "deep_ai")).toBe(true);
    expect(await service.getQuota(WS, "max_members")).toBe(10);
    // A feature route behind the entitlement middleware and requireFeature.
    const gated = paidApp(gateway);
    gated.get("/api/subscriptions/deep", requireFeature("deep_ai"), (c) => c.json({ plan: c.get("plan")?.subscription.plan_id }, 200));
    const before = await call(gated, "/api/subscriptions/deep");
    expect(before.status).toBe(200);
    expect(await before.json()).toEqual({ plan: "pro" });

    await endPeriod();
    const current = (await (await call(app, "/api/subscriptions/current")).json()) as {
      subscription: { plan_id: string; status: string; cancel_at_period_end: boolean };
    };
    expect(current.subscription).toMatchObject({ plan_id: "free", status: "active", cancel_at_period_end: false });
    expect(await service.hasFeature(WS, "deep_ai")).toBe(false);
    expect(await service.getQuota(WS, "max_members")).toBeNull();
    expect((await call(gated, "/api/subscriptions/deep")).status).toBe(403);
    expect(await service.isPaid(WS)).toBe(false);
    expect(audit.rows.filter((r) => r.action === "subscription.plan_lapsed")).toHaveLength(1);
    // Nothing is taken back, and free's credits for this period were already granted.
    expect(await ledgerKeys(WS)).toEqual(["plan-credits:free:0", paidPlanCreditKey("pro", orderId)]);
    // Getting the plan back needs a new payment.
    expect((await call(app, "/api/subscriptions/change", json({ planId: "pro" }))).status).toBe(402);
  });

  it("a lapse is the same through the entitlement middleware: the first request after the end sees the default tier", async () => {
    const gateway = createFakeGateway();
    const app = paidApp(gateway);
    await paidPro(app, gateway);
    await endPeriod();
    const probe = paidApp(gateway);
    probe.get("/api/subscriptions/probe", (c) => c.json({ plan: c.get("plan")?.subscription.plan_id }, 200));
    expect(await (await call(probe, "/api/subscriptions/probe")).json()).toEqual({ plan: "free" });
  });

  it("cancel at period end keeps the plan until the end, then the default tier", async () => {
    const gateway = createFakeGateway();
    const app = paidApp(gateway);
    await paidPro(app, gateway);
    const canceled = (await (await call(app, "/api/subscriptions/cancel", json({ immediately: false }))).json()) as {
      subscription: { plan_id: string; cancel_at_period_end: boolean };
    };
    expect(canceled.subscription).toMatchObject({ plan_id: "pro", cancel_at_period_end: true });
    expect((await new PlanService(db, "free").getSubscription(WS)).plan_id).toBe("pro");
    await endPeriod();
    expect((await new PlanService(db, "free").getSubscription(WS)).plan_id).toBe("free");
    expect(await subscription(WS)).toMatchObject({ plan_id: "free", status: "active", cancel_at_period_end: 0 });
  });

  it("a free plan with an ended period is unchanged; a lapse never undoes a renewal applied meanwhile", async () => {
    const service = new PlanService(db, "free");
    await service.subscribe(WS, "free", 30);
    await endPeriod();
    expect((await service.getSubscription(WS)).plan_id).toBe("free");
    const gateway = createFakeGateway();
    const app = paidApp(gateway);
    await paidPro(app, gateway);
    const end = (await subscription(WS))!.current_period_end;
    // The lapse write is conditional on the row it read: a renewal applied between its read and its write is kept.
    await endPeriod();
    let renewed = false;
    const racing = new Proxy(db, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (key !== "prepare") return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        return (sql: string) => {
          const statement = target.prepare(sql);
          if (renewed || !sql.startsWith("INSERT INTO sub_subscriptions")) return statement;
          renewed = true;
          const renew = () => target.prepare("UPDATE sub_subscriptions SET current_period_end = ? WHERE workspace_id = ?").bind(end, WS).run();
          return { bind: (...binds: unknown[]) => ({ run: async () => (await renew(), statement.bind(...(binds as never[])).run()) }) };
        };
      },
    });
    expect((await new PlanService(racing, "free").getSubscription(WS)).plan_id).toBe("pro");
    expect(renewed).toBe(true);
    expect(await subscription(WS)).toMatchObject({ plan_id: "pro", current_period_end: end });
    await endPeriod(); // without a renewal the same read does lapse it
    expect((await service.getSubscription(WS)).plan_id).toBe("free");
  });
});

describe("the default tier is never a priced plan (story 3.7 review)", () => {
  it("routes refuse a defaultTier the catalog prices; provisioning refuses a priced default plan and inserts nothing", async () => {
    expect(() => createPlanRoutes({ defaultTier: "pro", planCatalog: "pro:100:month" })).toThrow(/defaultTier "pro" is priced 100/);
    expect(() => createPlanRoutes({ defaultTier: "pro", planCatalog: "pro:0:month,team:100:month" })).not.toThrow();
    await new PlanService(db).createPlan("pro", "Pro", 100, "month");
    await expect(new PlanService(db, "pro").getSubscription(WS)).rejects.toThrow(/priced plan/);
    expect(await subscription(WS)).toBeNull();
  });
});

describe("refill keys and stuck refills (story 3.7 review)", () => {
  it("a paid refill whose key another operation holds is failed: the order stays unrefilled, it is logged, and retried after the delay", async () => {
    const gateway = createFakeGateway();
    const app = paidApp(gateway);
    const orderId = await startCheckout(app);
    // Something already holds the order's key with another amount (before the prefix was reserved, a client could).
    await walletCharger.grant(db, WS, 1, paidPlanCreditKey("pro", orderId), "squatter", "someone");
    gateway.setOrder(orderId, { status: "PAID" });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await (await webhook(app, await gateway.signWebhook(orderId))).json()).toMatchObject({ status: "applied", refill: "failed" });
    expect(error.mock.calls.flat().join(" ")).toMatch(/plan_refill_key_reused/);
    const row = await db
      .prepare("SELECT refilled, refill_retry_after FROM sub_plan_orders WHERE order_id = ?")
      .bind(orderId)
      .first<{ refilled: number; refill_retry_after: string | null }>();
    expect(row?.refilled).toBe(0);
    expect(Date.parse(row!.refill_retry_after!)).toBeGreaterThan(Date.now() + PLAN_CREDIT_RETRY_DELAY_MS - 60_000);
    expect(await balance(WS)).toBe(100_001);
  });

  it("stuck orders (a workspace that is gone) wait out their delay, so a newer order is refilled on the next run", async () => {
    const insert = (orderId: string, ws: string, appliedAt: string) =>
      db
        .prepare(
          "INSERT INTO sub_plan_orders (order_id, workspace_id, user_id, plan_id, amount_minor, currency, status, applied_at) VALUES (?, ?, 'u', 'pro', 100, 'INR', 'applied', ?)",
        )
        .bind(orderId, ws, appliedAt)
        .run();
    for (let i = 0; i < 50; i += 1) await insert(`plan_${String(i).padStart(24, "0")}`, `ws_gone_${i}`, `2026-01-01T00:00:${String(i).padStart(2, "0")}.000Z`);
    await insert("plan_ffffffffffffffffffffffff", WS, "2026-06-01T00:00:00.000Z");
    const now = Date.now();
    const sweep = () => runPlanCreditSweep({ controller: { scheduledTime: now }, env: { DB: db }, options: credits });
    expect((await sweep()).refills).toBe(0); // the 50 oldest fill the window and all fail
    expect((await sweep()).refills).toBe(1); // they wait out their delay now; the newer one is refilled
    expect(await ledgerKeys(WS)).toEqual([paidPlanCreditKey("pro", "plan_ffffffffffffffffffffffff")]);
  });
});

describe("erasure keeps the money record (story 3.7 review)", () => {
  it("a user's erasure anonymizes sub_plan_orders.user_id instead of deleting the rows; an anonymized pending order is never applied", async () => {
    expect(manifest.privacy.tables.sub_plan_orders).toEqual({
      subject: "user",
      userColumn: "user_id",
      erase: "anonymize",
      anonymize: ["user_id"],
      export: true,
    });
    const gateway = createFakeGateway();
    const app = paidApp(gateway);
    const orderId = await startCheckout(app);
    // What the assembled eraseTenant runs for this rule.
    await db.prepare('UPDATE "sub_plan_orders" SET "user_id" = NULL WHERE workspace_id = ? AND "user_id" = ?').bind(WS, OWNER).run();
    expect(await orderRow(orderId)).toMatchObject({ user_id: null, amount_minor: 100, status: "pending" });
    gateway.setOrder(orderId, { status: "PAID" });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await (await webhook(app, await gateway.signWebhook(orderId))).json()).toEqual({ received: true, status: "verification_mismatch" });
    expect((await subscription(WS))?.plan_id).toBe("free");
  });
});
