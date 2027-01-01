// The wallet asks the app's credit source before it refuses a charge (walletCharger.useCreditSource). The source here stands in for
// subscription-plans' plan credits: it grants 100 credits once.
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { chargeAction, createWallet, walletCharger } from "../src/index.ts";
import { applyMigration } from "../src/index.ts";
import type { CreditSource, D1Like } from "../src/index.ts";
import migration from "../migrations/0001_credit_wallet.sql?raw";
import migration0002 from "../migrations/0002_workspace_scoped_idempotency.sql?raw";
import migration0003 from "../migrations/0003_order_currency.sql?raw";
import migration0004 from "../migrations/0004_milli_credits.sql?raw";
import migration0005 from "../migrations/0005_paid_credits.sql?raw";

const db = env.DB as D1Like;
const WS = "ws-source";
const wallet = createWallet(db, undefined);

const source = vi.fn<CreditSource>(async (on, workspaceId) => {
  await wallet.openWallet(workspaceId);
  await walletCharger.grant(on, workspaceId, 100_000, "due:1", "due");
});

beforeEach(async () => {
  for (const table of ["credit_ledger", "credit_orders", "credit_wallets", "credit_action_costs"]) await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  for (const sql of [migration, migration0002, migration0003, migration0004, migration0005]) await applyMigration(db, sql);
  source.mockClear();
  walletCharger.useCreditSource(source);
});
afterEach(() => walletCharger.useCreditSource(undefined));

describe("the wallet's credit source", () => {
  test("is not asked for a charge the balance covers, nor for a balance read that needs nothing", async () => {
    await wallet.openWallet(WS, 5_000);
    expect(await walletCharger.debit(db, WS, 5_000, "a", "x")).toMatchObject({ ok: true, balanceAfterMilli: 0 });
    expect(await walletCharger.balanceMilli(db, WS)).toBe(0);
    expect(await walletCharger.balanceMilli(db, WS, 0)).toBe(0);
    expect(source).not.toHaveBeenCalled();
  });

  test("opens the way for a charge, a needed balance, a free action and a transfer", async () => {
    expect(await walletCharger.balanceMilli(db, "ws-1", 1_000)).toBe(100_000);
    expect(await walletCharger.debit(db, "ws-2", 1_000, "a", "x")).toMatchObject({ ok: true, duplicate: false, balanceAfterMilli: 99_000 });
    const free = { userId: "u", action: "ping", idempotencyKey: "f", defaults: new Map([["ping", 0]]) };
    expect(await chargeAction(db, "ws-3", free)).toMatchObject({ ok: true, chargedMilli: 0, balanceAfterMilli: 100_000 });
    const transfer = { fromWorkspaceId: "ws-4", toWorkspaceId: "ws-2", userId: "u", amountMilli: 1_000, idempotencyKey: "t" };
    expect(await wallet.transfer(transfer)).toMatchObject({ ok: true, balanceAfterMilli: 99_000 });
  });

  test("a charge that is still too much is refused with what is there now, and takes nothing", async () => {
    expect(await walletCharger.debit(db, WS, 100_001, "a", "x")).toEqual({ ok: false, code: "INSUFFICIENT_CREDITS", balanceMilli: 100_000 });
    expect(await walletCharger.balanceMilli(db, WS)).toBe(100_000);
  });

  test("twenty charges at once on an empty wallet: one grant, each key charged once", async () => {
    const charges = Array.from({ length: 20 }, (_, i) => walletCharger.debit(db, WS, 10_000, `k${i % 15}`, "x"));
    const answers = await Promise.all(charges);
    const taken = answers.filter((a) => a.ok && !a.duplicate);
    expect(taken).toHaveLength(10);
    expect(await walletCharger.balanceMilli(db, WS)).toBe(0);
    const topups = await db.prepare("SELECT COUNT(*) AS n FROM credit_ledger WHERE type = 'topup'").first<{ n: number }>();
    expect(topups?.n).toBe(1);
  });

  test("the same charge, or the same transfer, twice at once for all there is: done once, and both are told so", async () => {
    for (let round = 0; round < 5; round += 1) {
      const ws = `ws-both-${round}`;
      const answers = await Promise.all([1, 2].map(() => walletCharger.debit(db, ws, 100_000, "k", "x")));
      expect(answers.map((a) => a.ok && a.duplicate).sort()).toEqual([false, true]);
      await wallet.openWallet("ws-to");
      const transfer = { fromWorkspaceId: `ws-from-${round}`, toWorkspaceId: "ws-to", userId: "u", amountMilli: 100_000, idempotencyKey: "t" };
      expect((await Promise.all([wallet.transfer(transfer), wallet.transfer(transfer)])).map((t) => t.ok && t.duplicate).sort()).toEqual([false, true]);
    }
    expect(await walletCharger.balanceMilli(db, "ws-to")).toBe(500_000);
  });

  test("a retry of a charge that went through stays that charge, and a key used for something else stays refused", async () => {
    await wallet.openWallet(WS, 1_000);
    expect(await walletCharger.debit(db, WS, 1_000, "a", "x")).toMatchObject({ ok: true, duplicate: false });
    expect(await walletCharger.debit(db, WS, 1_000, "a", "x")).toMatchObject({ ok: true, duplicate: true });
    expect(await walletCharger.debit(db, WS, 2_000, "a", "x")).toMatchObject({ ok: false, code: "IDEMPOTENCY_KEY_REUSED" });
    expect(source).not.toHaveBeenCalled();
  });

  test("a source that fails, or none, leaves the refusal as it was", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    source.mockRejectedValueOnce(new Error("no table"));
    expect(await walletCharger.debit(db, WS, 1_000, "a", "x")).toMatchObject({ ok: false, code: "WALLET_NOT_FOUND" });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("credit_source_error"));
    walletCharger.useCreditSource(undefined);
    expect(await walletCharger.debit(db, WS, 1_000, "a", "x")).toMatchObject({ ok: false, code: "WALLET_NOT_FOUND" });
    log.mockRestore();
  });
});
