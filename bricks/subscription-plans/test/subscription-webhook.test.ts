// Story 14.11: signed subscription events through POST /plans/webhook, and what an app's gates and owner then see.
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_GRACE_DAYS,
  PlanService,
  applySubscriptionEvent,
  checkEntitlement,
  linkProviderSubscription,
  listUnappliedPayments,
  planLookup,
  requireEntitlement,
  requireLimit,
  runPlanCreditSweep,
} from "../src/index.ts";
import type { PlanCreditCharger, PlanEnv } from "../src/index.ts";
import { keepPendingEvent } from "../src/pending-events.ts";
import { TERMS, appWith, at, count, db, deliver, failed, link, paid, planOf, reset } from "./support/billing.ts";

const app = appWith();
const OPTIONS = { graceDays: 3, credits: {} };
const current = async (ws = "ws_a") =>
  (await (await app.request("/api/subscriptions/current", { headers: { "x-ws": ws } }, env)).json()) as {
    subscription: Record<string, unknown>;
    unapplied_payment?: { reason: string };
    paid_not_in_force?: unknown[];
  };
/** Moves the end of access of ws_a into the past. */
const expire = async () => {
  await db.prepare("UPDATE sub_provider_links SET access_ends_at = ? WHERE failed_period IS NOT NULL").bind(at(-0.001)).run();
  await db.prepare("UPDATE sub_subscriptions SET current_period_end = ?, grace_ends_at = ?").bind(at(-0.01), at(-0.001)).run();
};

beforeEach(reset);

describe("signed subscription events", () => {
  it("renews, falls behind, keeps the plan for the grace period, and recovers", async () => {
    await link();
    expect((await paid(app, -31, -1)).body).toEqual({ received: true, status: "applied" });
    expect((await failed(app, -1, 29)).status).toBe(200);
    expect((await current()).subscription).toMatchObject({ plan_id: "pro", status: "past_due", grace_ends_at: at(-1 + DEFAULT_GRACE_DAYS) });
    await paid(app, -1, 29);
    expect(await planOf()).toBe("pro/active");
  });

  it("answers 401 to a wrong secret and an old signature, and changes nothing", async () => {
    await link();
    expect((await paid(app, -1, 29, { secret: "whsec_other" })).status).toBe(401);
    expect((await paid(app, -1, 29, { signedAt: Date.now() - 10 * 60_000 })).status).toBe(401);
    expect(await count("sub_provider_events")).toBe(0);
    expect(await planOf()).toBe("free/active");
  });

  it("gives an app that sets 0 days no grace, and refuses a setting out of range", async () => {
    await link();
    await paid(appWith({ pastDueGraceDays: 0 }), -29, 1);
    expect((await current()).subscription.grace_ends_at).toBe(at(1));
    expect(() => appWith({ pastDueGraceDays: 61 })).toThrow(RangeError);
  });

  it("never gives a one-off plan a grace period", async () => {
    const service = new PlanService(db);
    await service.subscribe("ws_a", "pro");
    await db.prepare("UPDATE sub_subscriptions SET current_period_end = ?").bind(at(-0.001)).run();
    expect(await planOf()).toBe("free/active");
  });

  it("does not touch another workspace's plan", async () => {
    await link();
    await link("ws_b", "b");
    await paid(app, -1, 29, { sub: "b" });
    expect(await planOf()).toBe("free/active");
    expect(await planOf("ws_b")).toBe("pro/active");
    await deliver(app, "canceled", 0, 0, { sub: "a" });
    await failed(app, 29, 59, { sub: "a" });
    expect(await planOf("ws_b")).toBe("pro/active");
  });
});

describe("events that arrive before the subscription is linked", () => {
  it("keeps them, once each, and applies them when it is linked", async () => {
    await failed(app, -1, 29);
    expect((await paid(app, -1, 29, { id: "evt_first" })).body.status).toBe("kept");
    await paid(app, -1, 29, { id: "evt_first" });
    expect(await count("sub_pending_provider_events")).toBe(2);
    expect(await planOf()).toBe("free/active");
    expect(await link()).toBe(true);
    expect(await planOf()).toBe("pro/active");
    expect(await count("sub_pending_provider_events")).toBe(0);
    expect((await paid(app, -1, 29, { id: "evt_first" })).body.status).toBe("already_processed");
  });

  it("applies an event that is kept while the link is being made", async () => {
    // The link commits right after the event's first look for it: the event must still find it.
    let raced = false;
    const racing = new Proxy(db, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (key !== "prepare") return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        return (sql: string) => {
          const statement = target.prepare(sql);
          if (raced || !sql.includes("DELETE FROM sub_pending_provider_events WHERE received_at")) return statement;
          raced = true;
          return { bind: (...binds: unknown[]) => ({ run: async () => (await link(), statement.bind(...(binds as never[])).run()) }) };
        };
      },
    });
    const event = {
      eventId: "evt_race",
      type: "paid" as const,
      occurredAt: at(0),
      subscriptionId: "sub_a",
      customerId: "cus_a",
      period: { start: at(-1), end: at(29) },
      amountMinor: 4900,
      currency: "INR",
    };
    expect(await applySubscriptionEvent(racing, event, { graceDays: 3, credits: {} })).toMatchObject({ status: "applied" });
    expect(raced).toBe(true);
    expect(await planOf()).toBe("pro/active");
  });

  it("drops them after seven days and never keeps more than the limit", async () => {
    const event = (id: string) => ({ eventId: id, type: "canceled" as const, occurredAt: at(0), subscriptionId: `sub_${id}`, customerId: "cus_x" });
    const now = Date.parse(at(0));
    for (const id of ["1", "2"]) expect(await keepPendingEvent(db, event(id), now, 2)).toBe(true);
    expect(await keepPendingEvent(db, event("3"), now, 2)).toBe(false);
    expect(await keepPendingEvent(db, event("2"), now, 2)).toBe(true); // a repeat of a kept one is still kept
    expect(await keepPendingEvent(db, event("3"), now + 8 * 86_400_000, 2)).toBe(true);
    expect(await count("sub_pending_provider_events")).toBe(1);
  });

  it("asks the provider to send an event again when there is no room", async () => {
    await db
      .prepare(
        "WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 5000) INSERT INTO sub_pending_provider_events SELECT 'f' || i, 'sub_f', '{}', ? FROM c",
      )
      .bind(at(0))
      .run();
    expect((await paid(app, -1, 29)).status).toBe(503);
  });
});

describe("a payment that does not match", () => {
  it.each([
    ["amount", { amountMinor: 3900 }],
    ["amount", { amountMinor: 5782 }],
    ["currency", { currency: "USD" }],
    ["period", { period: undefined }],
  ])("is refused for its %s, and shown to the workspace, the gate and the operator", async (reason, event) => {
    await link();
    expect((await paid(app, -1, 29, { event, id: "evt_odd" })).body.status).toBe("verification_mismatch");
    await paid(app, -1, 29, { event, id: "evt_odd" });
    expect(await planOf()).toBe("free/active");
    expect((await current()).unapplied_payment).toMatchObject({ reason });
    expect(await current("ws_b")).not.toHaveProperty("unapplied_payment");
    expect(await checkEntitlement(db, "ws_a", { feature: "deep_ai" })).toMatchObject({ allowed: false, reason: "payment_not_applied" });

    const list = (headers: Record<string, string>) => app.request("/api/plans/unapplied-payments", { headers }, { ...env, PX_PLATFORM_OPERATORS: "op" });
    expect((await list({ "x-user": "u_owner", "x-ws": "ws_a" })).status).toBe(403);
    expect((await list({})).status).toBe(401);
    const seen = (await (await list({ "x-user": "op" })).json()) as { payments: unknown[] };
    expect(seen.payments).toHaveLength(1);
    expect(seen.payments[0]).toMatchObject({ workspace_id: "ws_a", reason });

    await paid(app, -1, 29, { happened: 1 });
    expect(await current()).not.toHaveProperty("unapplied_payment");
  });
});

describe("a paid plan beside a linked one", () => {
  it("keeps the higher price in force, shows the other, and lets it take over when the first one ends", async () => {
    await linkProviderSubscription(db, "ws_a", { ...TERMS, planId: "basic", amountMinor: 900, subscriptionId: "sub_a", customerId: "cus_a" }, OPTIONS);
    await new PlanService(db).subscribe("ws_a", "pro");
    expect((await paid(app, -1, 29, { event: { amountMinor: 900 } })).body.status).toBe("recorded");
    expect(await planOf()).toBe("pro/active");
    expect((await current()).paid_not_in_force).toEqual([{ plan_id: "basic", paid_through: at(29), provider_subscription_id: "sub_a" }]);
    expect((await listUnappliedPayments(db)).paid_not_in_force).toMatchObject([{ workspace_id: "ws_a", plan_id: "basic" }]);
    await expire();
    expect(await planLookup.currentPlanId(db, "ws_a")).toBe("basic");
    expect(await planOf()).toBe("basic/active");
    expect((await current()).subscription).toMatchObject({ provider_subscription_id: "sub_a", grace_ends_at: at(32) });
  });

  it("refuses a switch to another priced plan, which the provider would undo, and allows the free one", async () => {
    await link();
    await paid(app, -1, 29);
    const change = (planId: string) =>
      app.request(
        "/api/subscriptions/change",
        { method: "POST", body: JSON.stringify({ planId }), headers: { "x-ws": "ws_a", "content-type": "application/json" } },
        env,
      );
    expect((await change("basic")).status).toBe(409);
    expect(await planOf()).toBe("pro/active");
    expect((await change("free")).status).toBe(200);
  });
});

describe("plan credits", () => {
  const grants: string[] = [];
  let broken = false;
  const charger: PlanCreditCharger = {
    async grant(_db, workspaceId, milli, key) {
      if (broken) return { ok: false, code: "WALLET_NOT_FOUND" };
      const id = `${workspaceId} ${milli} ${key}`;
      const duplicate = grants.includes(id);
      if (!duplicate) grants.push(id);
      return { ok: true, duplicate };
    },
  };
  const options = { planCredits: "pro:100", charger };
  beforeEach(() => {
    grants.length = 0;
    broken = false;
  });

  it("are granted once per paid period, however often and in whatever order it is reported", async () => {
    await link();
    const credited = appWith(options);
    await paid(credited, -1, 29, { id: "evt_new" });
    await paid(credited, -1, 29, { id: "evt_new" });
    await paid(credited, -1, 29);
    await failed(credited, -1, 29);
    expect(grants).toHaveLength(1);
    await paid(credited, -31, -1);
    expect(grants).toHaveLength(2);
    expect(grants[0]).toMatch(/^ws_a 100000 /);
  });

  it("are granted by the schedule when the wallet could not take them", async () => {
    await link();
    broken = true;
    await paid(appWith(options), -1, 29);
    expect(grants).toHaveLength(0);
    broken = false;
    const later = { controller: { scheduledTime: Date.now() + 2 * 3_600_000 }, env: { DB: db }, options };
    expect((await runPlanCreditSweep(later)).refills).toBe(1);
    expect((await runPlanCreditSweep(later)).refills).toBe(0);
    expect(grants).toHaveLength(1);
  });
});

describe("entitlement gates", () => {
  const gated = new Hono<PlanEnv>();
  gated.use("*", async (c, next) => {
    const workspaceId = c.req.header("x-ws");
    if (workspaceId) c.set("ctx", { workspaceId, userId: "u", role: "member" });
    await next();
  });
  let used: number = 0;
  gated.get("/ai", requireEntitlement("deep_ai"), (c) => c.text("ok"));
  gated.get(
    "/projects",
    requireLimit("max_projects", () => used),
    (c) => c.text("ok"),
  );
  gated.get(
    "/seats",
    requireLimit("max_seats", () => 0),
    (c) => c.text("ok"),
  );
  const ask = async (path: string, headers: Record<string, string> = { "x-ws": "ws_a" }, bindings: object = env) => {
    const res = await gated.request(path, { headers }, bindings);
    const text = await res.text();
    return { status: res.status, ...(res.status === 200 ? {} : (JSON.parse(text) as { error: { code: string }; reason?: string })) };
  };

  it("answers 402 with the reason, and 200 inside the grace period", async () => {
    await link();
    expect(await ask("/ai")).toMatchObject({
      status: 402,
      error: { code: "ENTITLEMENT_REQUIRED" },
      reason: "feature_not_in_plan",
      required: "deep_ai",
      plan: "free",
    });
    await paid(app, -31, -1);
    await failed(app, -1, 29);
    expect(await ask("/ai")).toEqual({ status: 200 });
    expect(await checkEntitlement(db, "ws_a", { feature: "deep_ai" })).toMatchObject({ allowed: true, state: "past_due", graceEndsAt: at(2) });
    await expire();
    expect(await ask("/ai")).toMatchObject({ status: 402, reason: "payment_overdue" });
    await paid(app, -1, 29);
    expect(await ask("/ai")).toEqual({ status: 200 });
    await new PlanService(db).cancelSubscription("ws_a", true);
    expect(await ask("/ai")).toMatchObject({ status: 402, reason: "subscription_canceled" });
  });

  it("checks a limit against what the app counted", async () => {
    used = 0;
    expect(await ask("/projects")).toEqual({ status: 200 });
    used = 1;
    expect(await ask("/projects")).toMatchObject({ status: 402, reason: "limit_reached", limit: 1 });
    expect(await ask("/seats")).toMatchObject({ status: 402, reason: "limit_not_in_plan" });
    used = Number.NaN;
    expect(await ask("/projects")).toMatchObject({ status: 503, error: { code: "ENTITLEMENT_UNAVAILABLE" } });
  });

  it("never lets a request through without a workspace or when the plan cannot be read", async () => {
    expect((await ask("/ai", {})).status).toBe(400);
    const down = { DB: { prepare: () => ({ bind: () => ({ first: () => Promise.reject(new Error("down")) }) }) } };
    expect(await ask("/ai", { "x-ws": "ws_a" }, down)).toMatchObject({ status: 503, error: { code: "ENTITLEMENT_UNAVAILABLE" } });
    expect((await ask("/ai", { "x-ws": "ws_a" }, { DB: undefined })).status).toBe(503);
  });

  it("does not take a feature from the object prototype", async () => {
    expect(await checkEntitlement(db, "ws_a", { feature: "constructor" })).toMatchObject({ allowed: false });
  });
});
