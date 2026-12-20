import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { workspaceMiddleware } from "@tangebricks/multi-workspace";
import type { WorkspaceEnv } from "@tangebricks/multi-workspace";
import mwMigration from "../../multi-workspace/migrations/0001_multi_workspace.sql?raw";
import { stubIdentity } from "../../multi-workspace/test/support/stub-identity.ts";
import walletMigration from "../migrations/0001_credit_wallet.sql?raw";
import walletMigration0002 from "../migrations/0002_workspace_scoped_idempotency.sql?raw";
import walletMigration0003 from "../migrations/0003_order_currency.sql?raw";
import walletMigration0004 from "../migrations/0004_milli_credits.sql?raw";
import walletMigration0005 from "../migrations/0005_paid_credits.sql?raw";
import { createWallet, createWalletRoutes } from "../src/index.ts";

// Story 4.29 (issue #177): the balance read retries a temporary D1 error, so GET /wallet answers the right balance.
const db = env.DB as D1Like;

/** The real database, except that the next `times` balance reads (SELECTs of credit_wallets) throw `message`. */
function flakyBalanceReads(message: string, times: number): { db: D1Like; thrown: () => number } {
  let left = times;
  let thrown = 0;
  const failing = (stmt: object): object =>
    new Proxy(stmt, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (typeof value !== "function") return value;
        if (prop === "bind") return (...args: unknown[]) => failing((value as (...a: unknown[]) => object).apply(target, args));
        return (...args: unknown[]) => {
          if (left > 0) {
            left--;
            thrown++;
            return Promise.reject(new Error(`D1_ERROR: ${message}`));
          }
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
  const flaky: D1Like = {
    prepare: (sql) => {
      const stmt = db.prepare(sql);
      return /^\s*select\b/i.test(sql) && /\bfrom\s+credit_wallets\b/i.test(sql) ? (failing(stmt) as typeof stmt) : stmt;
    },
    batch: (statements) => db.batch(statements),
    exec: (sql) => db.exec(sql),
  };
  return { db: flaky, thrown: () => thrown };
}

const buildApp = () => {
  const app = new Hono<WorkspaceEnv>();
  app.use("/api/*", stubIdentity);
  app.use("/api/wallet", workspaceMiddleware);
  app.route("/api", createWalletRoutes({ creditsPerUnit: 10, minOrderAmount: 100 }));
  return app;
};
const getWallet = (DB: D1Like) =>
  buildApp().fetch(new Request("http://localhost/api/wallet", { headers: { "x-test-user": "user-1", "x-workspace-id": "ws-retry" } }), { DB });

beforeEach(async () => {
  for (const table of ["credit_ledger", "credit_orders", "credit_wallets", "credit_action_costs", "mw_members", "mw_workspaces"])
    await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  for (const sql of [mwMigration, walletMigration, walletMigration0002, walletMigration0003, walletMigration0004, walletMigration0005])
    await applyMigration(db, sql);
  await db.prepare("INSERT INTO mw_workspaces (id, name, owner_id) VALUES ('ws-retry', 'ws-retry', 'user-1')").run();
  await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES ('ws-retry', 'user-1', 'owner')").run();
  const wallet = createWallet(db, undefined);
  await wallet.openWallet("ws-retry");
  await wallet.refund({ workspaceId: "ws-retry", userId: "user-1", amountMilli: 12_345, reason: "seed", idempotencyKey: "seed" });
});

describe("credit-wallet balance read on a temporary D1 error", () => {
  it("GET /wallet answers the right balance when the first balance read throws 'Network connection lost'", async () => {
    const flaky = flakyBalanceReads("Network connection lost.", 1);
    const res = await getWallet(flaky.db);
    expect(flaky.thrown()).toBe(1);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ currentBalance: 12.345, currentBalanceMilli: 12_345 });
  });

  it("a permanent error is not retried: GET /wallet answers 500 as before, after one read", async () => {
    const flaky = flakyBalanceReads("D1 DB is overloaded. Requests queued for too long.", 5);
    const res = await getWallet(flaky.db);
    expect(flaky.thrown()).toBe(1);
    expect(res.status).toBe(500);
  });
});
