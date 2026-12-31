// Story 14.54: all timed jobs of an app in one run of its Cron Trigger, as the assembled app calls them, on real rows. A D1
// database on the Free plan answers 50 queries in one invocation (1,000 on Paid;
// https://developers.cloudflare.com/d1/platform/limits/), and each statement of a batch is counted as one here.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyMigration, runAppSchedules } from "@tangebricks/sdk";
import type { AppScheduleJob, D1Like, TransactionalEmail } from "@tangebricks/sdk";
import { walletCharger } from "../bricks/credit-wallet/src/index.ts";
import wallet0001 from "../bricks/credit-wallet/migrations/0001_credit_wallet.sql?raw";
import wallet0002 from "../bricks/credit-wallet/migrations/0002_workspace_scoped_idempotency.sql?raw";
import wallet0003 from "../bricks/credit-wallet/migrations/0003_order_currency.sql?raw";
import wallet0004 from "../bricks/credit-wallet/migrations/0004_milli_credits.sql?raw";
import wallet0005 from "../bricks/credit-wallet/migrations/0005_paid_credits.sql?raw";
import cron0001 from "../bricks/cron-alarms/migrations/0001_cron_alarms.sql?raw";
import cron0002 from "../bricks/cron-alarms/migrations/0002_catch_up.sql?raw";
import { runScheduledCronAlarms } from "../bricks/cron-alarms/src/index.ts";
import { runDunningSweep, runPlanCreditSweep, runSubscriptionStartSweep } from "../bricks/subscription-plans/src/index.ts";
import { appWith, at, count, db, failed, link, paid, reset } from "../bricks/subscription-plans/test/support/billing.ts";
import { Provider } from "../bricks/subscription-plans/test/support/provider.ts";

const FREE_QUERIES = 50;
const MINUTE = 60_000;
const NOW = Date.parse(at(200));
const SCHEDULES =
  "CREATE TABLE px_schedules (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, brick_id TEXT NOT NULL, schedule_id TEXT NOT NULL, cron_expression TEXT NOT NULL, " +
  "payload_json TEXT NOT NULL DEFAULT '{}', active INTEGER NOT NULL DEFAULT 1, next_run_at TEXT NOT NULL, last_run_at TEXT, created_at TEXT NOT NULL)";

/** The database, counting each statement that runs; past `max` it answers as D1 does. */
function limited(max = Number.POSITIVE_INFINITY): { db: D1Like; ran: () => number } {
  let n = 0;
  const count = (by: number) => {
    n += by;
    if (n > max) throw new Error("D1_ERROR: Too many API requests by single worker invocation.");
  };
  const real = new WeakMap<object, unknown>();
  const statement = (inner: any): any => {
    const wrapped = {
      bind: (...values: unknown[]) => statement(inner.bind(...values)),
      ...Object.fromEntries(["first", "all", "run", "raw"].map((name) => [name, async (...args: unknown[]) => (count(1), inner[name](...args))])),
    };
    real.set(wrapped, inner);
    return wrapped;
  };
  const wrapped = {
    prepare: (sql: string) => statement(db.prepare(sql)),
    batch: async (list: object[]) => (count(list.length), db.batch(list.map((s) => real.get(s)) as never)),
    exec: async (sql: string) => (count(1), db.exec(sql)),
  };
  return { db: wrapped as unknown as D1Like, ran: () => n };
}

const seen = new Set<string>();
const box: TransactionalEmail[] = [];
const mailer = {
  send: async (_env: unknown, mail: TransactionalEmail) => {
    box.push(mail);
    return { status: "sent" as const, externalId: "m", delivered: true as const };
  },
};
const provider = new Provider();
const credits = { charger: walletCharger, planCredits: "free:100,pro:1000", creditPeriod: "month" as const };
const jobs: AppScheduleJob[] = [
  { brickId: "subscription-plans", id: "plan-credits", run: (input) => runPlanCreditSweep({ ...input, options: credits }) },
  {
    brickId: "subscription-plans",
    id: "dunning-emails",
    run: (input) => runDunningSweep({ ...input, options: { dunningEmails: true, defaultTier: "free", mailer } }),
  },
  {
    brickId: "subscription-plans",
    id: "subscription-starts",
    run: (input) => runSubscriptionStartSweep({ ...input, options: { recurringSubscriptions: true, gateway: provider.gateway, ...credits } }),
  },
  { brickId: "cron-alarms", id: "due-schedules", run: (input) => runScheduledCronAlarms(input as never) },
];
/** One firing: how many statements it ran, and whether a job failed. */
async function fire(minute: number, max?: number, run = jobs): Promise<{ ran: number; failed: boolean }> {
  const one = limited(max);
  const controller = { scheduledTime: NOW + minute * MINUTE, cron: "* * * * *" };
  const failed = await runAppSchedules({ controller, env: { DB: one.db }, jobs: run }).then(
    () => false,
    (error: unknown) => (seen.add(String(error)), true),
  );
  return { ran: one.ran(), failed };
}

/** An app that was used for months while its jobs did not run: workspaces on the free plan, unpaid ones, and saved schedules. */
async function used(free: number, unpaid: number, schedules: number): Promise<void> {
  const app = appWith();
  const workspace = async (ws: string) => {
    await db.prepare("INSERT INTO mw_workspaces (id, name, owner_id) VALUES (?, ?, ?)").bind(ws, ws, `u_${ws}`).run();
    await db
      .prepare('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)')
      .bind(`u_${ws}`, ws, `${ws}@example.test`, at(0), at(0))
      .run();
    await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES (?, ?, 'owner')").bind(ws, `u_${ws}`).run();
  };
  for (let i = 0; i < free; i += 1) {
    await workspace(`free_${i}`);
    await db
      .prepare("INSERT INTO sub_subscriptions (workspace_id, plan_id, status, current_period_end, created_at) VALUES (?, 'free', 'active', ?, ?)")
      .bind(`free_${i}`, at(4000), at(0))
      .run();
  }
  for (let i = 0; i < unpaid; i += 1) {
    await workspace(`unpaid_${i}`);
    await link(`unpaid_${i}`, `unpaid_${i}`);
    await paid(app, 168, 198, { sub: `unpaid_${i}` });
    await failed(app, 198, 228, { sub: `unpaid_${i}` }); // access for three more days: one reminder is due
  }
  for (let i = 0; i < schedules; i += 1) {
    const row = [`s_${i}`, "free_0", "0 9 * * *", at(1)];
    await db
      .prepare("INSERT INTO cron_schedules (id, workspace_id, target_url, cron_expression, next_run_at) VALUES (?, ?, 'https://hook.example', ?, ?)")
      .bind(...row)
      .run();
    await db
      .prepare(
        "INSERT INTO px_schedules (id, workspace_id, brick_id, schedule_id, cron_expression, next_run_at, created_at) VALUES (?1, ?2, 'cron-alarms', ?1, ?3, ?4, ?4)",
      )
      .bind(...row)
      .run();
  }
}

beforeEach(async () => {
  await reset();
  for (const table of ["credit_ledger", "credit_orders", "credit_wallets", "credit_action_costs", "px_schedules", "cron_history", "cron_schedules"])
    await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  for (const sql of [wallet0001, wallet0002, wallet0003, wallet0004, wallet0005, cron0001, cron0002]) await applyMigration(db, sql);
  await db.prepare(SCHEDULES).run();
  box.length = 0;
  seen.clear();
  for (const level of ["warn", "error", "log"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});

describe("all jobs in one run", () => {
  it("fits the Free plan's queries when little is due", async () => {
    await used(2, 1, 2);
    const first = await fire(0);
    const quiet = await fire(1);
    expect([first.failed, quiet.failed, ...seen]).toEqual([false, false]);
    expect(first.ran).toBeLessThanOrEqual(FREE_QUERIES);
    expect(quiet.ran).toBeLessThanOrEqual(10);
  });

  it("goes over them in a larger app, and then finishes over the next minutes with nothing done twice", async () => {
    await used(25, 4, 12);
    const all = [];
    for (let minute = 0; minute < 40; minute += 1) all.push(await fire(minute, FREE_QUERIES));
    const over = all.filter((run) => run.failed).length;
    expect(over).toBeGreaterThan(0);
    expect([...seen].filter((error) => !error.includes("Too many API requests"))).toEqual([]);
    expect(all.slice(-5).every((run) => !run.failed)).toBe(true);

    expect(await count("credit_ledger", "workspace_id LIKE 'free_%'")).toBe(25);
    expect(await count("credit_wallets", "workspace_id LIKE 'free_%'")).toBe(25);
    expect(box.map((mail) => mail.to).sort()).toEqual([0, 1, 2, 3].map((i) => `unpaid_${i}@example.test`));
    for (const table of ["px_schedules", "cron_schedules"])
      expect(await count(table, `active = 1 AND datetime(next_run_at) <= datetime('${new Date(NOW + 40 * MINUTE).toISOString()}')`)).toBe(0);
  });

  it("a workspace whose members alone need more queries than Free allows does not hold up the others", async () => {
    await used(1, 3, 0);
    for (let i = 0; i < 60; i += 1) {
      await db
        .prepare('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?1, ?1, ?1, 1, ?2, ?2)')
        .bind(`m_${String(i)}`, at(0))
        .run();
      await db
        .prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES ('unpaid_0', ?, 'member')")
        .bind(`m_${String(i)}`)
        .run();
    }
    await db.prepare("UPDATE sub_provider_links SET dunning_next_at = ? WHERE workspace_id = 'unpaid_0'").bind(at(100)).run(); // the first in line
    // As a resolver of an app's own may do: one query for each member.
    const permissions = (on: D1Like) => async (query: { ctx: { role: string } }) => {
      await on.prepare("SELECT 1 AS n").first();
      return query.ctx.role === "owner";
    };
    const options = { dunningEmails: true, defaultTier: "free", mailer, permissions: permissions as never };
    const only: AppScheduleJob[] = [{ brickId: "subscription-plans", id: "dunning-emails", run: (input) => runDunningSweep({ ...input, options }) }];
    for (let minute = 0; minute < 5; minute += 1) await fire(minute, FREE_QUERIES, only);
    expect(box.map((mail) => mail.to).sort()).toEqual(["unpaid_1@example.test", "unpaid_2@example.test"]);
  });

  it("a larger app's first run stays far below the Paid plan's queries", async () => {
    await used(50, 10, 12);
    const { ran } = await fire(0);
    expect(ran).toBeGreaterThan(FREE_QUERIES);
    expect(ran).toBeLessThanOrEqual(600);
  });
});
