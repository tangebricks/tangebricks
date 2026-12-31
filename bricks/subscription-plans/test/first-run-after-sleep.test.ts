// Story 14.54: an app whose timed jobs never ran wakes up after months. What the first runs do to money, mail and plans.
// Real rows, the real handlers, credit-wallet's real ledger; only the mail sender and the payment provider are stand-ins.
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { AppScheduleInput, SubscriptionEvent, TransactionalEmail } from "@tangebricks/sdk";
import { walletCharger } from "@tangebricks/credit-wallet";
import wallet0001 from "../../credit-wallet/migrations/0001_credit_wallet.sql?raw";
import wallet0002 from "../../credit-wallet/migrations/0002_workspace_scoped_idempotency.sql?raw";
import wallet0003 from "../../credit-wallet/migrations/0003_order_currency.sql?raw";
import wallet0004 from "../../credit-wallet/migrations/0004_milli_credits.sql?raw";
import wallet0005 from "../../credit-wallet/migrations/0005_paid_credits.sql?raw";
import { applySubscriptionEvent, planInForce, runDunningSweep, runPlanCreditSweep, runSubscriptionStartSweep } from "../src/index.ts";
import type { PlanCreditsConfig } from "../src/index.ts";
import type { AccessFields } from "../src/plan-state.ts";
import { appWith, at, count, db, failed, link, paid, reset } from "./support/billing.ts";
import { Provider } from "./support/provider.ts";

const DAY = 86_400_000;
const MINUTE = 60_000;
const CREDITS: PlanCreditsConfig = { charger: walletCharger, planCredits: "free:100,pro:1000", creditPeriod: "month" };
const NO_WALLET_YET: PlanCreditsConfig = { ...CREDITS, charger: { grant: async () => ({ ok: false, code: "WALLET_NOT_FOUND" }) } };
/** The provider events of the setup come in on this app; its jobs do not run. */
const app = appWith();
const day = (days: number) => Date.parse(at(days));

/** One firing of the Cron Trigger, with what the assembled app hands to a job (packages/sdk/src/app-schedules.ts). */
const firing = (nowMs: number): AppScheduleInput => ({
  controller: { scheduledTime: nowMs, cron: "* * * * *" },
  env: { DB: db },
  ctx: {},
  dueRows: [],
  firesFrom: new Date(nowMs - 2 * MINUTE).toISOString(),
});
const credits = (nowMs: number) => runPlanCreditSweep({ ...firing(nowMs), options: CREDITS });

const box: TransactionalEmail[] = [];
const mailer = {
  send: async (_env: unknown, mail: TransactionalEmail) => {
    box.push(mail);
    return { status: "sent" as const, externalId: "m", delivered: true as const };
  },
};
const dunning = (nowMs: number) => runDunningSweep({ ...firing(nowMs), options: { dunningEmails: true, defaultTier: "free", mailer } });
/** The mails sent since the last look. */
const mails = () => box.splice(0).map((mail) => `${mail.kind} ${mail.to}`);

async function workspace(id: string, owners = [`owner-${id}`]): Promise<void> {
  await db.prepare("INSERT INTO mw_workspaces (id, name, owner_id) VALUES (?, ?, ?)").bind(id, id, owners[0]!).run();
  for (const user of owners) {
    await db
      .prepare('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)')
      .bind(user, user, `${user}@example.test`, at(0), at(0))
      .run();
    await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES (?, ?, 'owner')").bind(id, user).run();
  }
}
/** A workspace whose plan was paid through `paidThrough` (days from now); unless `renews`, the renewal then failed. Three days of grace. */
async function subscriber(ws: string, paidThrough: number, renews = false): Promise<void> {
  await link(ws, ws);
  await paid(app, paidThrough - 30, paidThrough, { sub: ws });
  if (!renews) await failed(app, paidThrough, paidThrough + 30, { sub: ws });
}
const row = async (ws: string) =>
  (await db.prepare("SELECT * FROM sub_subscriptions WHERE workspace_id = ?").bind(ws).first<AccessFields & { plan_id: string }>())!;
const plan = async (ws: string) => `${(await row(ws)).plan_id}/${(await row(ws)).status}`;
const ledger = async (ws: string) =>
  (await db.prepare("SELECT idempotency_key AS k FROM credit_ledger WHERE workspace_id = ? ORDER BY rowid").bind(ws).all<{ k: string }>()).results.map((r) =>
    r.k.replace(/order:.*/, "order"),
  );
const balance = async (ws: string) => (await walletCharger.balanceMilli(db, ws)) / 1000;

beforeEach(async () => {
  await reset();
  for (const table of ["credit_ledger", "credit_orders", "credit_wallets", "credit_action_costs"]) await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  for (const sql of [wallet0001, wallet0002, wallet0003, wallet0004, wallet0005]) await applyMigration(db, sql);
  box.length = 0;
  for (const level of ["warn", "error", "log"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("plan credits after months of sleep", () => {
  it("a free workspace gets the current period only, once, and two periods later one more", async () => {
    // One had its first credits when it signed up; the other never had any.
    for (const [ws, granted] of [
      ["ws_read", 0],
      ["ws_never", null],
    ] as const) {
      await workspace(ws);
      await db
        .prepare(
          "INSERT INTO sub_subscriptions (workspace_id, plan_id, status, current_period_end, created_at, credits_granted_period) VALUES (?, 'free', 'active', '2036-01-15T09:00:00.000Z', '2026-01-15T09:00:00.000Z', ?)",
        )
        .bind(ws, granted)
        .run();
    }
    const july = Date.parse("2026-07-20T12:00:00Z");
    expect(await credits(july)).toMatchObject({ scanned: 2, granted: 2, refills: 0 });
    for (const later of [0, MINUTE, 2 * MINUTE]) expect(await credits(july + later)).toMatchObject({ scanned: 0, granted: 0, refills: 0 });
    for (const ws of ["ws_read", "ws_never"]) expect([await ledger(ws), await balance(ws)]).toEqual([["plan-credits:free:6"], 100]);

    const september = Date.parse("2026-09-20T12:00:00Z");
    expect(await credits(september)).toMatchObject({ granted: 2 });
    expect(await credits(september + MINUTE)).toMatchObject({ scanned: 0, granted: 0 });
    for (const ws of ["ws_read", "ws_never"]) expect([await ledger(ws), await balance(ws)]).toEqual([["plan-credits:free:6", "plan-credits:free:8"], 200]);
  });

  it("paid orders whose credits failed months ago get them once; the ended plan gets nothing for the time after", async () => {
    await workspace("ws_a");
    await link("ws_a", "ws_a");
    const broken = appWith(NO_WALLET_YET);
    await paid(broken, -31, -1, { sub: "ws_a" });
    await paid(broken, -1, 29, { sub: "ws_a" });
    expect([await count("sub_plan_orders", "status = 'applied' AND refilled = 0"), await balance("ws_a")]).toEqual([2, 0]);

    // Two paid periods, so two grants; none for the five months nobody paid for.
    expect(await credits(day(200))).toMatchObject({ scanned: 0, granted: 0, refills: 2 });
    for (const later of [0, MINUTE, 62 * DAY]) expect(await credits(day(200) + later)).toMatchObject({ scanned: 0, granted: 0, refills: 0 });
    expect([await ledger("ws_a"), await balance("ws_a")]).toEqual([["plan-credits:pro:order", "plan-credits:pro:order"], 2000]);
  });

  it("a plan that dunning ends gives the free plan's credits of the current period only", async () => {
    await workspace("ws_a");
    await subscriber("ws_a", 20);
    expect(await credits(day(200))).toMatchObject({ granted: 0, refills: 0 });
    await dunning(day(200));
    expect(await plan("ws_a")).toBe("free/active");
    expect(await credits(day(200) + MINUTE)).toMatchObject({ granted: 1 });
    expect(await credits(day(200) + 2 * MINUTE)).toMatchObject({ scanned: 0, granted: 0 });
    expect([await ledger("ws_a"), await balance("ws_a")]).toEqual([["plan-credits:free:6"], 100]);
  });
});

describe("dunning after months of sleep", () => {
  it("writes at most one mail per person and plan, about now, and ends only the plans whose access is over", async () => {
    await workspace("ws_months");
    await workspace("ws_days", ["ann", "ben"]);
    await workspace("ws_yesterday");
    await workspace("ws_silent");
    const now = day(200);
    await subscriber("ws_months", 20); // access over since day 23
    await subscriber("ws_days", 197.9); // access until day 200.9: the first two steps are past
    await subscriber("ws_yesterday", 196); // access over since day 199
    await subscriber("ws_silent", 100, true); // access over since day 103, but no failed payment was ever reported
    const inForce = async (ws: string) => planInForce(await row(ws), 4900, now);
    // The access is gone or not before the job runs: the job only writes it down.
    expect([await inForce("ws_months"), await inForce("ws_days"), await inForce("ws_yesterday"), await inForce("ws_silent")]).toEqual([
      false,
      true,
      false,
      false,
    ]);

    expect(await dunning(now)).toMatchObject({ scanned: 3, sent: 3 });
    expect(mails().sort()).toEqual([
      "billing-final-notice ann@example.test",
      "billing-final-notice ben@example.test",
      "billing-plan-ended owner-ws_yesterday@example.test",
    ]);
    expect([await plan("ws_months"), await plan("ws_days"), await plan("ws_yesterday")]).toEqual(["free/active", "pro/past_due", "free/active"]);
    expect(await plan("ws_silent")).toBe("pro/active"); // this job does not look at it; the next read of the plan ends it

    for (const later of [0, MINUTE, 2 * MINUTE, 60 * MINUTE, 0.8 * DAY]) expect(await dunning(now + later)).toMatchObject({ scanned: 0, sent: 0 });
    await dunning(now + DAY);
    await dunning(now + DAY + MINUTE);
    expect(mails().sort()).toEqual(["billing-plan-ended ann@example.test", "billing-plan-ended ben@example.test"]);
    expect(await plan("ws_days")).toBe("free/active");
    expect(await dunning(now + 60 * DAY)).toMatchObject({ scanned: 0, sent: 0 });
  });

  it("works through a pile of plans that ended long ago without a single mail", async () => {
    for (let i = 0; i < 12; i += 1) {
      await workspace(`ws_${i}`);
      await subscriber(`ws_${i}`, 20 + i);
    }
    expect([await dunning(day(200)), await dunning(day(200) + MINUTE), await dunning(day(200) + 2 * MINUTE)]).toMatchObject([
      { scanned: 10, sent: 0 },
      { scanned: 2, sent: 0 },
      { scanned: 0, sent: 0 },
    ]);
    expect([await count("sub_subscriptions", "plan_id = 'free'"), box.length]).toEqual([12, 0]);
  });
});

describe("subscription starts after months of sleep", () => {
  let provider: Provider;
  const sweep = (nowMs: number) => {
    vi.setSystemTime(nowMs); // this job reads the clock itself
    const input = { ...firing(nowMs), options: { recurringSubscriptions: true, gateway: provider.gateway, pastDueGraceDays: 3, ...CREDITS } };
    return runSubscriptionStartSweep(input);
  };
  /** The provider calls made since the last look. */
  const calls = () => provider.calls.splice(0);
  async function start(ws: string): Promise<void> {
    const on = { gateway: provider.gateway, recurringSubscriptions: true, paymentEnvironment: "sandbox", publicOrigin: "https://app.example" };
    const headers = { "x-ws": ws, "content-type": "application/json" };
    const res = await appWith(on).request("https://app.example/api/subscriptions/start", { method: "POST", body: '{"planId":"pro"}', headers }, env);
    expect(res.status).toBe(201);
  }
  beforeEach(() => {
    provider = new Provider();
  });

  it("asks about five a run, each once a day while there is no answer, and never again after one", async () => {
    for (let i = 0; i < 7; i += 1) await start(`ws_${i}`);
    calls();
    provider.faults.set("fetchStart", "down");
    const now = day(150);
    const perRun: number[] = [];
    for (const later of [0, MINUTE, 2 * MINUTE, 60 * MINUTE, 0.9 * DAY, DAY, DAY + MINUTE, DAY + 2 * MINUTE]) {
      await sweep(now + later);
      perRun.push(calls().length);
    }
    expect(perRun).toEqual([5, 2, 0, 0, 0, 5, 2, 0]);
    expect(await count("sub_subscription_starts", "status = 'open'")).toBe(7);

    provider.faults.clear();
    for (const { state } of provider.pages.values()) Object.assign(state, { status: "expired", url: null });
    expect([await sweep(now + 3 * DAY), await sweep(now + 3 * DAY + MINUTE), await sweep(now + 9 * DAY)]).toMatchObject([
      { settled: 5 },
      { settled: 2 },
      { settled: 0, waiting: 0 },
    ]);
    expect(calls()).toHaveLength(7);
    expect([await count("sub_subscription_starts", "status = 'closed'"), await count("sub_provider_links"), await count("credit_ledger")]).toEqual([7, 0, 0]);
  });

  it("a completed checkout is linked, and turns the plan on and adds its credits once only with a payment that was received", async () => {
    const now = day(150);
    for (const ws of ["ws_paid", "ws_unheard"]) {
      await workspace(ws);
      await start(ws);
      provider.complete(`sub_${ws}`);
    }
    const payment: SubscriptionEvent = {
      eventId: "evt_early",
      type: "paid",
      occurredAt: at(148),
      subscriptionId: "sub_ws_paid",
      customerId: "cus_ws_paid",
      period: { start: at(148), end: at(178) },
      amountMinor: 4900,
      currency: "INR",
    };
    expect(await applySubscriptionEvent(db, payment, { graceDays: 3, credits: CREDITS, nowMs: day(148) })).toEqual({ status: "kept" });
    calls();
    expect(await sweep(now)).toEqual({ settled: 2, waiting: 0, ended: 0 });
    expect(calls()).toEqual(["fetchStart", "fetchStart"]);
    expect(await sweep(now + MINUTE)).toEqual({ settled: 0, waiting: 0, ended: 0 });
    expect(await credits(now + MINUTE)).toMatchObject({ granted: 1, refills: 0 }); // ws_unheard is on the free plan: its current period
    expect(calls()).toEqual([]);
    expect([await plan("ws_paid"), await ledger("ws_paid"), await balance("ws_paid")]).toEqual(["pro/active", ["plan-credits:pro:order"], 1000]);
    // Linked, so its next payment counts; but nothing says that this one was paid.
    expect(await count("sub_provider_links", "workspace_id = 'ws_unheard' AND paid_through IS NULL")).toBe(1);
    expect([await count("sub_subscriptions", "workspace_id = 'ws_unheard' AND plan_id = 'pro'"), await balance("ws_unheard")]).toEqual([0, 100]);
  });

  it("a payment that waited for months is kept until its checkout is settled, whichever job runs first; an unrelated one goes", async () => {
    const now = day(150);
    const old = async (ws: string, sub = `sub_${ws}`) => {
      const period = { start: at(130), end: at(160) };
      const said = { type: "paid" as const, occurredAt: at(130), period, amountMinor: 4900, currency: "INR" };
      const event: SubscriptionEvent = { eventId: `evt_${sub}`, subscriptionId: sub, customerId: `cus_${ws}`, ...said };
      expect(await applySubscriptionEvent(db, event, { graceDays: 3, credits: CREDITS, nowMs: day(130) })).toEqual({ status: "kept" });
    };
    const waiting = async () =>
      (await db.prepare("SELECT event_id AS id FROM sub_pending_provider_events ORDER BY event_id").all<{ id: string }>()).results.map((r) => r.id);
    for (const ws of ["ws_paid", "ws_expired"]) {
      await workspace(ws);
      await start(ws);
      if (ws === "ws_paid") provider.complete("sub_ws_paid"); // completes the page made last
      await old(ws);
    }
    await old("another_product");

    // The provider cannot be reached on the first run: the job that clears events runs before the answer is there, more than once.
    provider.faults.set("fetchStart", "down");
    for (const later of [0, MINUTE]) {
      await dunning(now + later);
      expect(await sweep(now + later)).toMatchObject({ settled: 0 });
      expect(await waiting()).toEqual(["evt_sub_ws_expired", "evt_sub_ws_paid"]);
    }
    provider.faults.clear();
    for (const { state } of provider.pages.values()) if (state.status !== "complete") Object.assign(state, { status: "expired", url: null });
    for (const later of [DAY, DAY + MINUTE]) {
      await dunning(now + later);
      await sweep(now + later);
    }
    expect([await plan("ws_paid"), await ledger("ws_paid"), await balance("ws_paid")]).toEqual(["pro/active", ["plan-credits:pro:order"], 1000]);
    await dunning(now + DAY + 2 * MINUTE);
    // Its checkout ended without a payment here, so nothing waits for that one any more.
    expect(await waiting()).toEqual([]);
    expect(await balance("ws_expired")).toBe(0);
  });

  it("after refused deletions it asks about five workspaces a run, five subscriptions each, once", async () => {
    for (let w = 0; w < 6; w += 1) for (let s = 0; s < 6; s += 1) await link(`ws_${w}`, `${w}_${s}`);
    await db.prepare("UPDATE sub_provider_links SET check_at = ?").bind(at(-150)).run();
    const perRun: number[] = [];
    for (const later of [0, 1, 2]) {
      await sweep(day(0) + later * MINUTE);
      perRun.push(calls().length);
    }
    expect(perRun).toEqual([25, 5, 0]);
  });
});
