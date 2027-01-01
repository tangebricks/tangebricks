// A workspace has its plan's credits on its first use, whatever that is: an assembled app with the billing side of the starter app
// (FIRST_CREDITS_BLUEPRINT: planCredits "free:100,pro:1000", credit-wallet, llm-gateway) in workerd with real D1. A made-up AI binding
// answers.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, test } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { executeWalletDebit, walletCharger } from "@tangebricks/credit-wallet";
import { call, resetAndMigrate } from "./support/assembled-app.ts";
import type { App } from "./support/assembled-app.ts";

type AssembledApp = App & { scheduled(controller: { scheduledTime?: number; cron?: string }, env: unknown, ctx?: unknown): Promise<void> };
const entryLoaders = import.meta.glob("../../../out/first-credits/src/index.ts") as Record<string, () => Promise<{ default: AssembledApp }>>;
const app = (await Object.values(entryLoaders)[0]!()).default;
const sql = import.meta.glob("../../../out/first-credits/migrations/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const db = env.DB as unknown as D1Like;
const DAY = 86_400_000;
const withAi = { ...env, AI: { run: async () => ({ response: "hi", usage: { prompt_tokens: 5, completion_tokens: 5 } }) } };

type Reply = { status: number; json: Record<string, any> };
async function api(method: string, path: string, opts: { user?: string; ws?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Reply> {
  const res = await call(app, method, path, { env: withAi, ...opts });
  return { status: res.status, json: JSON.parse(res.text || "{}") as Record<string, any> };
}
async function workspaceOf(user: string): Promise<string> {
  const created = await api("POST", "/api/workspaces", { user, body: { name: `${user}'s` } });
  expect(created.status).toBe(201);
  return created.json.workspace.id as string;
}
const ask = (ws: string, user = "alice") => api("POST", "/api/ai/generate", { user, ws, body: { prompt: "hello" } });
const rows = async (sqlText: string, ...binds: unknown[]) =>
  (
    await db
      .prepare(sqlText)
      .bind(...binds)
      .all<Record<string, any>>()
  ).results;
const grants = (ws: string) => rows("SELECT idempotency_key, amount_milli FROM credit_ledger WHERE workspace_id = ? AND type = 'topup' ORDER BY rowid", ws);
const balance = (ws: string) => walletCharger.balanceMilli(db, ws);
const ONE_GRANT = [{ idempotency_key: "plan-credits:free:0", amount_milli: 100_000 }];

beforeEach(async () => {
  await resetAndMigrate(db, sql);
});

/** Counts the database queries the app makes while `run` runs: statements, with a batch counted as what it holds. */
async function queriesOf(run: (counted: unknown) => Promise<unknown>): Promise<string[]> {
  const seen: string[] = [];
  const wrap = (statement: any, sqlText: string): any =>
    new Proxy(statement, {
      get(target, key) {
        if (key === "bind") return (...binds: unknown[]) => wrap(target.bind(...binds), sqlText);
        if (key === "unwrapped") return target;
        const value = target[key];
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (["first", "all", "run", "raw"].includes(String(key))) seen.push(sqlText);
          return value.apply(target, args);
        };
      },
    });
  const counted = new Proxy(env.DB as any, {
    get(target, key) {
      if (key === "prepare") return (sqlText: string) => wrap(target.prepare(sqlText), sqlText);
      if (key === "batch")
        return (statements: any[]) => {
          seen.push(...statements.map(() => "batch"));
          return target.batch(statements.map((s) => s.unwrapped));
        };
      const value = target[key];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  await run({ ...withAi, DB: counted });
  return seen;
}
const planQueries = (seen: string[]) => seen.filter((q) => /sub_subscriptions|sub_plans/.test(q));

describe("the first use of a new workspace finds its plan's credits", () => {
  test("an AI call before anything has read the plan", async () => {
    const ws = await workspaceOf("alice");
    const res = await ask(ws);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(await balance(ws)).toBe(99_000);
    expect(await grants(ws)).toEqual(ONE_GRANT);
  });

  test("GET /wallet says 100", async () => {
    const ws = await workspaceOf("alice");
    expect((await api("GET", "/api/wallet", { user: "alice", ws })).json.currentBalanceMilli).toBe(100_000);
    expect(await grants(ws)).toEqual(ONE_GRANT);
  });

  test("an AI call with an API key", async () => {
    const ws = await workspaceOf("alice");
    const made = await api("POST", "/api/api-keys", { user: "alice", ws, body: { name: "agent", role: "admin" } });
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    const res = await api("POST", "/api/ai/generate", { headers: { "x-api-key": made.json.rawKey }, body: { prompt: "hello" } });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(await grants(ws)).toEqual(ONE_GRANT);
  });

  test("every other charge: a deduction, a priced action, a free action, a workflow step, a transfer and host code", async () => {
    const first = async (use: (ws: string) => Promise<unknown>, left: number) => {
      const ws = await workspaceOf("alice");
      await use(ws);
      expect(await balance(ws)).toBe(left);
      expect(await grants(ws)).toEqual(ONE_GRANT);
    };
    const ok = async (reply: Promise<Reply>) => {
      const res = await reply;
      expect(res.status, JSON.stringify(res.json)).toBe(200);
    };
    await first((ws) => ok(api("POST", "/api/wallet/deduct", { user: "alice", ws, body: { amount: 10, reason: "x", idempotencyKey: "d1" } })), 90_000);
    for (const [cost, left] of [
      [2, 98_000],
      [0, 100_000],
    ] as const)
      await first(async (ws) => {
        await ok(api("PUT", "/api/wallet/costs/export", { user: "alice", ws, body: { cost } }));
        await ok(api("POST", "/api/wallet/charge", { user: "alice", ws, body: { action: "export", idempotencyKey: "c1" } }));
      }, left);
    await first(async (ws) => {
      const ctx = { nodeId: "n1", workspaceId: ws, data: { amount: 5 }, inputs: { in: { userId: "alice" } }, binding: () => db };
      expect(await executeWalletDebit(ctx as unknown as Parameters<typeof executeWalletDebit>[0])).toMatchObject({ out: { charged: 5 } });
    }, 95_000);
    await first(async (ws) => expect(await walletCharger.debit(db, ws, 1_000, "h1", "host")).toMatchObject({ ok: true, balanceAfterMilli: 99_000 }), 99_000);
    const to = await workspaceOf("bob");
    await api("GET", "/api/wallet", { user: "bob", ws: to });
    await first((ws) => ok(api("POST", "/api/wallet/transfer", { user: "alice", ws, body: { toWorkspaceId: to, amount: 30, idempotencyKey: "t1" } })), 70_000);
  });

  test("a workspace from before, with credits of its own and no subscription, gets the month's credits when it runs short", async () => {
    const ws = await workspaceOf("alice");
    await walletCharger.grant(db, ws, 5_000, "welcome", "operator");
    expect(await walletCharger.debit(db, ws, 2_000, "a", "host")).toMatchObject({ ok: true, balanceAfterMilli: 3_000 });
    expect(await rows("SELECT 1 FROM sub_subscriptions WHERE workspace_id = ?", ws)).toEqual([]);
    expect(await walletCharger.debit(db, ws, 50_000, "b", "host")).toMatchObject({ ok: true, balanceAfterMilli: 53_000 });
    expect(await grants(ws)).toEqual([{ idempotency_key: "welcome", amount_milli: 5_000 }, ...ONE_GRANT]);
  });
});

describe("the credits of a month are granted once", () => {
  test("ten first uses at the same moment, of every kind, with the sweep and a plan read between them", async () => {
    const ws = await workspaceOf("alice");
    const now = { scheduledTime: Date.now(), cron: "* * * * *" };
    const asked = [ask(ws), ask(ws), ask(ws), ask(ws)];
    const others = [
      api("GET", "/api/wallet", { user: "alice", ws }),
      api("GET", "/api/subscriptions/current", { user: "alice", ws }),
      api("GET", "/api/subscriptions/current", { user: "alice", ws }),
      app.scheduled(now, env),
      walletCharger.debit(db, ws, 1_000, "p1", "host"),
      walletCharger.debit(db, ws, 1_000, "p1", "host"),
    ];
    expect((await Promise.all(asked)).map((r) => r.status)).toEqual([200, 200, 200, 200]);
    await Promise.all(others);
    await app.scheduled(now, env);
    expect(await grants(ws)).toEqual(ONE_GRANT);
    expect(await balance(ws)).toBe(95_000);
    expect(await rows("SELECT plan_id FROM sub_subscriptions WHERE workspace_id = ?", ws)).toEqual([{ plan_id: "free" }]);
    expect(await rows("SELECT 1 AS n FROM audit_events WHERE workspace_id = ? AND action = 'subscription.plan_credits_granted'", ws)).toHaveLength(1);
  });

  test("a stop after the subscription was made, or after the grant and before it was noted, ends in one grant", async () => {
    const ws = await workspaceOf("alice");
    // After the subscription: the grant did not happen.
    await api("GET", "/api/subscriptions/current", { user: "alice", ws });
    await db.prepare("DELETE FROM credit_ledger WHERE workspace_id = ?").bind(ws).run();
    await db.prepare("UPDATE credit_wallets SET balance_milli = 0 WHERE workspace_id = ?").bind(ws).run();
    await db.prepare("UPDATE sub_subscriptions SET credits_granted_period = NULL WHERE workspace_id = ?").bind(ws).run();
    expect((await ask(ws)).status).toBe(200);
    // After the grant: all of it is spent, and the note is missing.
    expect(await walletCharger.debit(db, ws, 99_000, "all", "host")).toMatchObject({ ok: true, balanceAfterMilli: 0 });
    await db.prepare("UPDATE sub_subscriptions SET credits_granted_period = NULL WHERE workspace_id = ?").bind(ws).run();
    expect((await ask(ws)).status).toBe(402);
    expect((await ask(ws)).status).toBe(402);
    expect(await grants(ws)).toEqual(ONE_GRANT);
    expect(await rows("SELECT credits_granted_period AS p FROM sub_subscriptions WHERE workspace_id = ?", ws)).toEqual([{ p: 0 }]);
  });

  test("a new month: its credits are there for the first call, once", async () => {
    const ws = await workspaceOf("alice");
    await ask(ws);
    await walletCharger.debit(db, ws, 99_000, "all", "host");
    await db
      .prepare("UPDATE sub_subscriptions SET created_at = ? WHERE workspace_id = ?")
      .bind(new Date(Date.now() - 35 * DAY).toISOString(), ws)
      .run();
    expect((await Promise.all([ask(ws), ask(ws), ask(ws)])).map((r) => r.status)).toEqual([200, 200, 200]);
    expect(await grants(ws)).toEqual([...ONE_GRANT, { idempotency_key: "plan-credits:free:1", amount_milli: 100_000 }]);
    expect(await balance(ws)).toBe(97_000);
  });
});

describe("who gets none", () => {
  const debit = (ws: string) => walletCharger.debit(db, ws, 1_000, `k-${ws}`, "host");
  const subscriptions = (ws: string) => rows("SELECT plan_id, status FROM sub_subscriptions WHERE workspace_id = ?", ws);

  test("a suspended workspace, new or with a wallet, also from the sweep; it gets this month's once it is back", async () => {
    const fresh = await workspaceOf("alice");
    const older = await workspaceOf("alice");
    await ask(older);
    await walletCharger.debit(db, older, 99_000, "all", "host");
    await db
      .prepare("UPDATE sub_subscriptions SET created_at = ? WHERE workspace_id = ?")
      .bind(new Date(Date.now() - 65 * DAY).toISOString(), older)
      .run();
    await db.prepare("UPDATE mw_workspaces SET suspended = 1, suspended_reason = 'operator'").run();
    expect(await debit(fresh)).toMatchObject({ ok: false, code: "WALLET_NOT_FOUND" });
    expect(await debit(older)).toMatchObject({ ok: false, code: "INSUFFICIENT_CREDITS" });
    await app.scheduled({ scheduledTime: Date.now(), cron: "* * * * *" }, env);
    expect(await subscriptions(fresh)).toEqual([]);
    expect(await grants(fresh)).toEqual([]);
    expect(await grants(older)).toEqual(ONE_GRANT);
    await db.prepare("UPDATE mw_workspaces SET suspended = 0, suspended_reason = NULL").run();
    expect(await debit(older)).toMatchObject({ ok: true, balanceAfterMilli: 99_000 });
    expect(await grants(older)).toHaveLength(2);
  });

  test("a deleted workspace leaves nothing behind", async () => {
    const ws = await workspaceOf("alice");
    await ask(ws);
    expect((await api("DELETE", `/api/workspaces/${ws}`, { user: "alice" })).status).toBe(200);
    expect(await debit(ws)).toMatchObject({ ok: false, code: "WALLET_NOT_FOUND" });
    expect(await debit("never-made")).toMatchObject({ ok: false, code: "WALLET_NOT_FOUND" });
    expect(await rows("SELECT workspace_id FROM sub_subscriptions UNION SELECT workspace_id FROM credit_wallets")).toEqual([]);
  });

  test("a paid plan, paid for or past due, gets no free credits; what is due after it ends is what a plan read gives", async () => {
    const ws = await workspaceOf("alice");
    // The app writes its plan catalog once for each database object, and every test starts with empty tables.
    await db
      .prepare("INSERT OR IGNORE INTO sub_plans (id, name, price_cents, billing_interval, features_json) VALUES ('pro', 'Pro', 100, 'month', '{}')")
      .run();
    const later = new Date(Date.now() + 5 * DAY).toISOString();
    const earlier = new Date(Date.now() - 5 * DAY).toISOString();
    const put = (status: string, periodEnd: string, link: string | null, grace: string | null) =>
      db
        .prepare(
          "INSERT OR REPLACE INTO sub_subscriptions (workspace_id, plan_id, status, current_period_end, cancel_at_period_end, created_at, updated_at, provider_subscription_id, grace_ends_at) VALUES (?, 'pro', ?, ?, 0, ?, ?, ?, ?)",
        )
        .bind(ws, status, periodEnd, earlier, earlier, link, grace)
        .run();
    await put("active", later, null, null);
    expect(await debit(ws)).toMatchObject({ ok: false });
    await put("past_due", earlier, "sub_1", later);
    expect(await debit(ws)).toMatchObject({ ok: false });
    const wallet = (counted: unknown) => call(app, "GET", "/api/wallet", { user: "alice", ws, env: counted });
    expect(planQueries(await queriesOf(wallet))).toHaveLength(1);
    expect(await grants(ws)).toEqual([]);
    expect(await subscriptions(ws)).toEqual([{ plan_id: "pro", status: "past_due" }]);
    await put("active", earlier, null, null);
    expect(await debit(ws)).toMatchObject({ ok: true });
    expect(await subscriptions(ws)).toEqual([{ plan_id: "free", status: "active" }]);
    expect(await grants(ws)).toEqual(ONE_GRANT);
  });
});

describe("what it costs", () => {
  test("a call the balance covers reads no plan; GET /wallet and a refusal read it once", async () => {
    const ws = await workspaceOf("alice");
    await ask(ws);
    const withDb = (method: string, path: string, body?: unknown) => (counted: unknown) =>
      call(app, method, path, { user: "alice", ws, ...(body ? { body } : {}), env: counted });
    const prompt = { prompt: "hello" };
    // Once first: the app writes its plan catalog once for each database object.
    expect(planQueries(await queriesOf(withDb("POST", "/api/ai/generate", prompt)))).toEqual([]);
    expect(planQueries(await queriesOf(withDb("GET", "/api/wallet")))).toHaveLength(1);
    await walletCharger.debit(db, ws, 98_000, "all", "host");
    expect(await balance(ws)).toBe(0);
    expect(planQueries(await queriesOf(withDb("POST", "/api/ai/generate", prompt)))).toHaveLength(1);
  });
});
