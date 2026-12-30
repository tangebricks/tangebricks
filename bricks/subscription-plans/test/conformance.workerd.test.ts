import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyMigration, type D1Like } from "@tangebricks/sdk";
import { runBrickConformance } from "@tangebricks/harness/conformance";
import { conformanceContext } from "../../multi-workspace/test/support/conformance-context.ts";
import m0001 from "../migrations/0001_subscription_plans.sql?raw";
import m0002 from "../migrations/0002_plan_credits.sql?raw";
import m0003 from "../migrations/0003_plan_orders.sql?raw";
import m0004 from "../migrations/0004_past_due.sql?raw";
import m0005 from "../migrations/0005_provider_subscription_starts.sql?raw";
import m0006 from "../migrations/0006_provider_subscription_ends.sql?raw";
import m0007 from "../migrations/0007_plan_order_offer.sql?raw";
import { createPlanRoutes, PlanService } from "../src/index.ts";

// The routes read the workspace from the verified context only; conformanceContext stands in for the identity and
// workspace middleware (the caller is an owner unless x-test-role says otherwise).
const app = new Hono();
app.use("*", conformanceContext());
app.route("/", createPlanRoutes());

const FAR = "2099-01-01T00:00:00.000Z";

// sub_subscriptions.plan_id references sub_plans(id) with no ON DELETE action, so D1 refuses to drop sub_plans while a
// subscription points at it. The kit resets the database between checks by dropping tables in sqlite_master order
// (sub_plans first), so the rows one check leaves are cleared here first. This only empties the brick's own workspace
// table between checks; every check still runs in full on the brick's real migrations.
afterEach(async () => {
  const db = env.DB as D1Like;
  const exists = await db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'sub_subscriptions'").first();
  if (exists) await db.prepare("DELETE FROM sub_subscriptions").run();
});

runBrickConformance({
  brickDir: "bricks/subscription-plans",
  app,
  // GET/POST /plans is the platform-wide plan catalog (manifest globalTables: sub_plans): every workspace buys from the
  // same plans, and only a platform operator writes them (tested below and in plans.test.ts).
  globalRoutes: ["/plans"],
  // PX_PLATFORM_OPERATORS is the host's platform operator list, read by the sdk's platformOperatorRefusal on POST /plans.
  // It is platform configuration every app may set, not a secret of this brick.
  allowedBindings: ["PX_PLATFORM_OPERATORS"],
  seed: async (db, { workspaceA, workspaceB }) => {
    await db
      .prepare("INSERT OR IGNORE INTO sub_plans (id, name, price_cents, billing_interval, features_json) VALUES ('free', 'Free', 0, 'month', '{}')")
      .run();
    await db
      .prepare(
        "INSERT OR IGNORE INTO sub_plans (id, name, price_cents, billing_interval, features_json) VALUES ('pro', 'Pro', 4900, 'month', '{\"deep_ai\":true}')",
      )
      .run();
    // A pays for Pro; B is on Free. Different plans, so B's own answer can be told from a leak of A's.
    await db
      .prepare("INSERT OR IGNORE INTO sub_subscriptions (workspace_id, plan_id, status, current_period_end) VALUES (?, 'pro', 'active', ?)")
      .bind(workspaceA, FAR)
      .run();
    await db
      .prepare("INSERT OR IGNORE INTO sub_subscriptions (workspace_id, plan_id, status, current_period_end) VALUES (?, 'free', 'active', ?)")
      .bind(workspaceB, FAR)
      .run();
    await db
      .prepare(
        "INSERT OR IGNORE INTO sub_provider_links (provider_subscription_id, workspace_id, customer_id, plan_id, amount_minor, currency, created_at) " +
          "VALUES ('sub_conf_alpha', ?, 'cus_conf_alpha', 'pro', 4900, 'INR', '2026-01-01T00:00:00.000Z')",
      )
      .bind(workspaceA)
      .run();
    // Story 14.11: a payment of A's that was not applied. A's own answer says so; B's never does.
    await db
      .prepare(
        "INSERT OR IGNORE INTO sub_provider_events (event_id, workspace_id, provider_subscription_id, type, outcome, occurred_at, apply_token, created_at) " +
          "VALUES ('evt_conf_alpha', ?, 'sub_conf_alpha', 'paid', 'refused:amount', '2026-01-01T00:00:00.000Z', 't', '2026-01-01T00:00:00.000Z')",
      )
      .bind(workspaceA)
      .run();
  },
  testRequests: [
    { method: "GET", path: "/subscriptions/current?workspaceId=ws_conf_alpha" },
    // B names A in the body: each write must act on B's own verified workspace and leave A's subscription as it was.
    { method: "POST", path: "/subscriptions/change", body: { workspaceId: "ws_conf_alpha", planId: "free" } },
    { method: "POST", path: "/subscriptions/cancel", body: { workspaceId: "ws_conf_alpha", immediately: true } },
  ],
  writeRequests: [
    { method: "POST", path: "/subscriptions/change", body: { planId: "free" } },
    { method: "POST", path: "/subscriptions/cancel", body: { immediately: false } },
  ],
  errorRequests: [
    // No identity or workspace.
    { method: "GET", path: "/subscriptions/current" },
    { method: "POST", path: "/subscriptions/change", body: { planId: "free" } },
    { method: "POST", path: "/subscriptions/cancel", body: {} },
    { method: "POST", path: "/plans", body: { id: "x", name: "X", priceCents: 0, billingInterval: "month" } },
    // A signed-in caller with a bad request.
    { method: "POST", path: "/subscriptions/change", headers: { "x-workspace-id": "ws_conf_err", "Content-Type": "application/json" }, body: "{not json" },
    { method: "POST", path: "/subscriptions/change", headers: { "x-workspace-id": "ws_conf_err", "Content-Type": "application/json" }, body: { planId: "" } },
    {
      method: "POST",
      path: "/subscriptions/change",
      headers: { "x-workspace-id": "ws_conf_err", "Content-Type": "application/json" },
      body: { planId: "no_such_plan" },
    },
    {
      method: "POST",
      path: "/subscriptions/change",
      headers: { "x-workspace-id": "ws_conf_err", "x-test-role": "member", "Content-Type": "application/json" },
      body: { planId: "free" },
    },
    // Story 3.7: no identity; and the provider webhook with no payment configured (503 NOT_CONFIGURED).
    { method: "POST", path: "/subscriptions/checkout", body: { planId: "pro" } },
    { method: "POST", path: "/plans/webhook", body: { order_id: "plan_000000000000000000000000" } },
    // Story 14.11: the payments of every workspace are for platform operators; no caller, and a workspace's owner.
    { method: "GET", path: "/plans/unapplied-payments" },
    { method: "GET", path: "/plans/unapplied-payments", headers: { "x-workspace-id": "ws_conf_err" } },
    // A workspace owner who is not a platform operator cannot write the global catalog.
    {
      method: "POST",
      path: "/plans",
      headers: { "x-workspace-id": "ws_conf_err", "Content-Type": "application/json" },
      body: { id: "x", name: "X", priceCents: 0, billingInterval: "month" },
    },
  ],
});

// Concurrency and replays of the write paths (story 3.2).
describe("subscription-plans: racing writes and replays", () => {
  const db = env.DB as D1Like;
  const WS = "ws_conf_race";

  beforeEach(async () => {
    await db.prepare("DROP TABLE IF EXISTS sub_subscriptions").run();
    await db.prepare("DROP TABLE IF EXISTS sub_provider_links").run();
    await db.prepare("DROP TABLE IF EXISTS sub_plans").run();
    await db.prepare("DROP TABLE IF EXISTS sub_plan_orders").run();
    await applyMigration(db, m0001);
    await applyMigration(db, m0002);
    await applyMigration(db, m0003);
    await applyMigration(db, m0004);
    await applyMigration(db, m0005);
    await applyMigration(db, m0006);
    await applyMigration(db, m0007);
  });

  const call = async (path: string, body?: unknown, headers: Record<string, string> = {}) =>
    app.request(
      path,
      {
        method: body === undefined ? "GET" : "POST",
        headers: { "Content-Type": "application/json", "x-workspace-id": WS, ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      { DB: db },
    );
  const subRows = async () =>
    Number((await db.prepare("SELECT COUNT(*) AS n FROM sub_subscriptions WHERE workspace_id = ?").bind(WS).first<{ n: number }>())?.n ?? 0);
  const periodEnd = async () =>
    (await db.prepare("SELECT current_period_end AS e FROM sub_subscriptions WHERE workspace_id = ?").bind(WS).first<{ e: string }>())?.e;

  it("ten racing first reads of a workspace provision exactly one subscription and one default plan", async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => call("/subscriptions/current")));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(await subRows()).toBe(1);
    expect((await db.prepare("SELECT COUNT(*) AS n FROM sub_plans").first<{ n: number }>())?.n).toBe(1);
  });

  it("two racing switches to the same plan leave one subscription on that plan", async () => {
    const service = new PlanService(db, "free");
    await service.createPlan("starter", "Starter", 0, "month", {});
    const [a, b] = await Promise.all([call("/subscriptions/change", { planId: "starter" }), call("/subscriptions/change", { planId: "starter" })]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(await subRows()).toBe(1);
    expect((await service.getSubscription(WS)).plan_id).toBe("starter");
  });

  it("regression: a replayed switch to the current plan changes nothing (it used to cut the free tier's period to 30 days)", async () => {
    await call("/subscriptions/current"); // provisions the default free plan for ten years
    const before = await periodEnd();
    expect(Date.parse(before!) - Date.now()).toBeGreaterThan(3000 * 86400 * 1000);
    for (let i = 0; i < 3; i += 1) expect((await call("/subscriptions/change", { planId: "free" }, { "Idempotency-Key": "replay" })).status).toBe(200);
    expect(await periodEnd()).toBe(before);
    expect(await subRows()).toBe(1);
  });

  it("a replayed switch to a paid plan the workspace already holds keeps its period and plan", async () => {
    const service = new PlanService(db, "free");
    await service.createPlan("pro", "Pro", 4900, "month", {});
    await service.subscribe(WS, "pro");
    const before = await periodEnd();
    const res = await call("/subscriptions/change", { planId: "pro" });
    expect(res.status).toBe(200);
    expect(await periodEnd()).toBe(before);
    expect((await service.getSubscription(WS)).plan_id).toBe("pro");
  });

  it("a switch back to the current plan after a scheduled cancel is not a no-op: it clears the cancel", async () => {
    await call("/subscriptions/current");
    expect((await call("/subscriptions/cancel", { immediately: false })).status).toBe(200);
    expect((await new PlanService(db).getSubscription(WS)).cancel_at_period_end).toBe(true);
    expect((await call("/subscriptions/change", { planId: "free" })).status).toBe(200);
    expect((await new PlanService(db).getSubscription(WS)).cancel_at_period_end).toBe(false);
  });

  it("racing cancels leave one canceled subscription and answer with it", async () => {
    await call("/subscriptions/current");
    const results = await Promise.all(Array.from({ length: 5 }, () => call("/subscriptions/cancel", { immediately: true })));
    for (const r of results) {
      expect(r.status).toBe(200);
      expect(((await r.json()) as { subscription: { status: string } }).subscription.status).toBe("canceled");
    }
    expect(await subRows()).toBe(1);
  });

  it("only a platform operator writes the global plan catalog", async () => {
    const plan = { id: "team", name: "Team", priceCents: 1900, billingInterval: "month" };
    const owner = await app.request(
      "/plans",
      { method: "POST", headers: { "Content-Type": "application/json", "x-workspace-id": WS, "x-test-user": "usr_owner" }, body: JSON.stringify(plan) },
      { DB: db, PX_PLATFORM_OPERATORS: "usr_op" },
    );
    expect(owner.status).toBe(403);
    expect(((await owner.json()) as { error: { code: string } }).error.code).toBe("FORBIDDEN");
    const op = await app.request(
      "/plans",
      { method: "POST", headers: { "Content-Type": "application/json", "x-workspace-id": WS, "x-test-user": "usr_op" }, body: JSON.stringify(plan) },
      { DB: db, PX_PLATFORM_OPERATORS: "usr_op" },
    );
    expect(op.status).toBe(201);
    expect((await new PlanService(db).getPlan("team"))?.price_cents).toBe(1900);
  });
});
