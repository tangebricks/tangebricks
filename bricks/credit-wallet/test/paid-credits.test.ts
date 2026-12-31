// Story 6.9: the wallet says whether a workspace has ever paid. `walletCharger.hasPaid` is true once a ledger row marked
// paid exists: the wallet's own verified-order top-up, or a grant made with `{ paid: true }` (subscription-plans' refill
// after a verified plan payment). Free-plan grants, operator grants, refunds, imports and transfers are never paid.
// Migration 0005 adds the marker and backfills it from the only keys a verified payment ever wrote.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { applyMigration, createFakeGateway, createWallet, walletCharger } from "../src/index.ts";
import type { D1Like } from "../src/index.ts";
import manifest from "../brick.manifest.json";
import migration0001 from "../migrations/0001_credit_wallet.sql?raw";
import migration0002 from "../migrations/0002_workspace_scoped_idempotency.sql?raw";
import migration0003 from "../migrations/0003_order_currency.sql?raw";
import migration0004 from "../migrations/0004_milli_credits.sql?raw";
import migration0005 from "../migrations/0005_paid_credits.sql?raw";

const db = env.DB as D1Like;
const WS_A = "ws-paid-a";
const WS_B = "ws-paid-b";
const USER = "usr_paid";

async function drop(): Promise<void> {
  for (const table of ["credit_ledger", "credit_orders", "credit_wallets", "credit_action_costs", "credit_paid_marks"])
    await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
}

async function migrateTo0004(): Promise<void> {
  for (const sql of [migration0001, migration0002, migration0003, migration0004]) await applyMigration(db, sql);
}

async function paidFlags(workspaceId: string): Promise<Record<string, number>> {
  const { results } = await db
    .prepare("SELECT idempotency_key, paid FROM credit_ledger WHERE workspace_id = ? ORDER BY rowid")
    .bind(workspaceId)
    .all<{ idempotency_key: string; paid: number }>();
  return Object.fromEntries(results.map((r) => [r.idempotency_key, r.paid]));
}

describe("hasPaid (story 6.9)", () => {
  beforeEach(async () => {
    expect.hasAssertions();
    await drop();
    await migrateTo0004();
    await applyMigration(db, migration0005);
    const wallet = createWallet(db, undefined);
    await wallet.openWallet(WS_A, 0);
    await wallet.openWallet(WS_B, 0);
  });

  test("the manifest lists migration 0005, then 0006 (story 14.47) last", () => {
    expect(manifest.migrations.slice(-2)).toEqual(["migrations/0005_paid_credits.sql", "migrations/0006_ledger_by_user.sql"]);
  });

  test("a new workspace, and one with no wallet, has not paid", async () => {
    expect(await walletCharger.hasPaid(db, WS_A)).toBe(false);
    expect(await walletCharger.hasPaid(db, "ws-without-wallet")).toBe(false);
    expect(await walletCharger.hasPaid(db, "")).toBe(false);
  });

  test("a verified order's top-up marks the workspace paid, and only that workspace", async () => {
    const gateway = createFakeGateway();
    const wallet = createWallet(db, gateway, { currency: "INR" });
    const { orderId } = await wallet.createOrder({ workspaceId: WS_A, userId: USER, amount: 100 });
    // Created but not paid yet: nothing credited, still unpaid.
    expect((await wallet.confirmOrder(orderId)).credited).toBe(false);
    expect(await walletCharger.hasPaid(db, WS_A)).toBe(false);
    gateway.setOrder(orderId, { status: "PAID" });
    expect((await wallet.confirmOrder(orderId)).credited).toBe(true);
    expect(await walletCharger.hasPaid(db, WS_A)).toBe(true);
    expect(await walletCharger.hasPaid(db, WS_B)).toBe(false);
    expect(await paidFlags(WS_A)).toEqual({ [`order:${orderId}`]: 1 });
  });

  test("free-plan and operator grants, refunds and transfers in are not paid", async () => {
    // A free plan's period grant and an operator grant: no `paid`.
    expect((await walletCharger.grant(db, WS_A, 100_000, "plan-credits:free:0", "plan credits: free period 0")).ok).toBe(true);
    expect((await walletCharger.grant(db, WS_A, 5_000, "platform-grant:k1", "goodwill", "usr_operator")).ok).toBe(true);
    // An explicit `paid: false` is the same as none.
    expect((await walletCharger.grant(db, WS_A, 1_000, "plan-credits:free:1", "plan credits: free period 1", "system", undefined, { paid: false })).ok).toBe(
      true,
    );
    // A charger debit and its refund (a refund is a top-up row too).
    expect((await walletCharger.debit(db, WS_A, 2_000, "ai:log1", "AI generation")).ok).toBe(true);
    expect((await walletCharger.refund(db, WS_A, 1_000, "ai:log1:refund", "ai:log1", "unused")).ok).toBe(true);
    expect(await walletCharger.hasPaid(db, WS_A)).toBe(false);
    // A paid workspace's transfer does not make the receiver paid.
    expect((await walletCharger.grant(db, WS_B, 10_000, "plan-credits:pro:order:o1", "paid period", "system", undefined, { paid: true })).ok).toBe(true);
    const moved = await createWallet(db, undefined).transfer({
      fromWorkspaceId: WS_B,
      toWorkspaceId: WS_A,
      userId: USER,
      amountMilli: 1_000,
      idempotencyKey: "t1",
    });
    expect(moved.ok).toBe(true);
    expect(await walletCharger.hasPaid(db, WS_B)).toBe(true);
    expect(await walletCharger.hasPaid(db, WS_A)).toBe(false);
    expect(Object.values(await paidFlags(WS_A))).toEqual([0, 0, 0, 0, 0, 0]);
  });

  test("a grant with { paid: true } marks the workspace paid; it stays paid after every credit is spent", async () => {
    expect(
      await walletCharger.grant(db, WS_A, 1_000, "plan-credits:pro:order:o2", "plan credits: pro paid period", "system", { order: "o2" }, { paid: true }),
    ).toEqual({ ok: true, balanceAfterMilli: 1_000, duplicate: false, opened: false });
    expect(await walletCharger.hasPaid(db, WS_A)).toBe(true);
    expect((await walletCharger.debit(db, WS_A, 1_000, "ai:all", "AI generation")).ok).toBe(true);
    expect(await walletCharger.balanceMilli(db, WS_A)).toBe(0);
    expect(await walletCharger.hasPaid(db, WS_A)).toBe(true);
  });

  test("a paid retry of a grant already on the ledger is a duplicate and marks that row paid; nothing else changes", async () => {
    const paid = { paid: true };
    expect((await walletCharger.grant(db, WS_A, 1_000, "k-paid", "paid", "system", undefined, paid)).ok).toBe(true);
    expect(await walletCharger.grant(db, WS_A, 1_000, "k-paid", "paid", "system", undefined, paid)).toMatchObject({ ok: true, duplicate: true });
    expect(await walletCharger.balanceMilli(db, WS_A)).toBe(1_000);
    // A grant written unpaid under a key hasPaid does not recognise (a host's own refill key), then retried as paid: the
    // retry adds nothing and marks the row, so a refill stuck between its grant and its bookkeeping still counts.
    expect((await walletCharger.grant(db, WS_B, 1_000, "host-refill:o9", "paid period")).ok).toBe(true);
    expect(await walletCharger.hasPaid(db, WS_B)).toBe(false);
    expect(await walletCharger.grant(db, WS_B, 1_000, "host-refill:o9", "paid period", "system", undefined, paid)).toMatchObject({
      ok: true,
      duplicate: true,
    });
    expect(await walletCharger.balanceMilli(db, WS_B)).toBe(1_000);
    expect(await walletCharger.hasPaid(db, WS_B)).toBe(true);
    // An unpaid retry never unmarks a paid row, and another amount under the key is still refused.
    expect(await walletCharger.grant(db, WS_B, 1_000, "host-refill:o9", "paid period")).toMatchObject({ ok: true, duplicate: true });
    expect(await walletCharger.hasPaid(db, WS_B)).toBe(true);
    expect(await walletCharger.grant(db, WS_A, 2_000, "k-paid", "paid", "system", undefined, paid)).toMatchObject({
      ok: false,
      code: "IDEMPOTENCY_KEY_REUSED",
    });
    // A paid grant cannot mark a row that is not a grant (a debit under the same key is another operation).
    expect((await walletCharger.debit(db, WS_A, 500, "k-debit", "AI generation")).ok).toBe(true);
    expect(await walletCharger.grant(db, WS_A, 500, "k-debit", "paid", "system", undefined, paid)).toMatchObject({ ok: false, code: "IDEMPOTENCY_KEY_REUSED" });
    expect((await paidFlags(WS_A))["k-debit"]).toBe(0);
  });

  test("markPaid records a payment that credits nothing, once per key, without a ledger row or a balance change", async () => {
    expect(await walletCharger.hasPaid(db, WS_A)).toBe(false);
    await walletCharger.markPaid(db, WS_A, "plan-order:o1");
    await walletCharger.markPaid(db, WS_A, "plan-order:o1");
    expect(await walletCharger.hasPaid(db, WS_A)).toBe(true);
    expect(await walletCharger.hasPaid(db, WS_B)).toBe(false);
    expect((await db.prepare("SELECT COUNT(*) AS n FROM credit_paid_marks").first<{ n: number }>())!.n).toBe(1);
    expect(await paidFlags(WS_A)).toEqual({});
    expect(await walletCharger.balanceMilli(db, WS_A)).toBe(0);
    await expect(walletCharger.markPaid(db, WS_A, "")).rejects.toThrow(RangeError);
    await expect(walletCharger.markPaid(db, "", "k")).rejects.toThrow(RangeError);
  });

  test("a verified-payment top-up written without the marker (by an older Worker during a deploy) still counts", async () => {
    const insert = (key: string, metadata: string) =>
      db
        .prepare(
          "INSERT INTO credit_ledger (id, workspace_id, user_id, type, amount_milli, balance_after_milli, reason, metadata, idempotency_key) VALUES (?, ?, 'u', 'topup', 1, 1, 'old worker', ?, ?)",
        )
        .bind(crypto.randomUUID(), WS_A, metadata, key)
        .run();
    // Not the order's own top-up (another order's metadata): not paid.
    await insert("order:order_q", JSON.stringify({ order_id: "order_other" }));
    expect(await walletCharger.hasPaid(db, WS_A)).toBe(false);
    await insert("order:order_r", JSON.stringify({ order_id: "order_r" }));
    expect(await walletCharger.hasPaid(db, WS_A)).toBe(true);
    const other = await db
      .prepare(
        "INSERT INTO credit_ledger (id, workspace_id, user_id, type, amount_milli, balance_after_milli, reason, metadata, idempotency_key) VALUES (?, ?, 'u', 'topup', 1, 1, 'old worker', '{}', 'plan-credits:pro:order:o6')",
      )
      .bind(crypto.randomUUID(), WS_B)
      .run();
    expect(other.success).toBe(true);
    expect(await walletCharger.hasPaid(db, WS_B)).toBe(true);
  });

  test("the provider's retry of an order an older Worker already credited marks its top-up paid", async () => {
    const gateway = createFakeGateway();
    const wallet = createWallet(db, gateway, { currency: "INR" });
    const { orderId } = await wallet.createOrder({ workspaceId: WS_A, userId: USER, amount: 10 });
    gateway.setOrder(orderId, { status: "PAID" });
    expect((await wallet.confirmOrder(orderId)).credited).toBe(true);
    // As an older Worker wrote it: no marker.
    await db.prepare("UPDATE credit_ledger SET paid = 0 WHERE workspace_id = ?").bind(WS_A).run();
    expect((await paidFlags(WS_A))[`order:${orderId}`]).toBe(0);
    expect(await wallet.confirmOrder(orderId)).toEqual({ status: "already_processed", credited: false });
    expect((await paidFlags(WS_A))[`order:${orderId}`]).toBe(1);
  });

  test("a concurrent confirmation that loses the race marks the winner's top-up too", async () => {
    const gateway = createFakeGateway();
    const wallet = createWallet(db, gateway, { currency: "INR" });
    const { orderId } = await wallet.createOrder({ workspaceId: WS_A, userId: USER, amount: 10 });
    gateway.setOrder(orderId, { status: "PAID" });
    const results = await Promise.all(Array.from({ length: 5 }, () => wallet.confirmOrder(orderId)));
    expect(results.filter((r) => r.credited)).toHaveLength(1);
    expect(results.filter((r) => r.status === "already_processed")).toHaveLength(4);
    expect(await paidFlags(WS_A)).toEqual({ [`order:${orderId}`]: 1 });
  });

  test("a marker that cannot be written never changes the answer to a processed order", async () => {
    const gateway = createFakeGateway();
    const wallet = createWallet(db, gateway, { currency: "INR" });
    const { orderId } = await wallet.createOrder({ workspaceId: WS_A, userId: USER, amount: 10 });
    gateway.setOrder(orderId, { status: "PAID" });
    expect((await wallet.confirmOrder(orderId)).credited).toBe(true);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const real = db;
    const failing: D1Like = {
      batch: (st) => real.batch(st),
      exec: (q) => real.exec(q),
      prepare: (q) => (q.startsWith("UPDATE credit_ledger SET paid") ? real.prepare("SELECT no_such_column FROM credit_ledger") : real.prepare(q)),
    };
    expect(await createWallet(failing, gateway, { currency: "INR" }).confirmOrder(orderId)).toEqual({ status: "already_processed", credited: false });
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/marking a processed order's top-up paid failed/), expect.any(String));
    error.mockRestore();
  });

  test("the column refuses anything but 0 or 1", async () => {
    await expect(
      db
        .prepare(
          "INSERT INTO credit_ledger (id, workspace_id, user_id, type, amount_milli, balance_after_milli, reason, paid) VALUES ('x', ?, 'u', 'topup', 1, 1, 'r', 2)",
        )
        .bind(WS_A)
        .run(),
    ).rejects.toThrow(/CHECK constraint failed/);
  });
});

describe("migration 0005 backfill (story 6.9)", () => {
  beforeEach(async () => {
    expect.hasAssertions();
    await drop();
    await migrateTo0004();
    const insert = (ws: string, type: string, amount: number, key: string, metadata: string | null) =>
      db
        .prepare(
          "INSERT INTO credit_ledger (id, workspace_id, user_id, type, amount_milli, balance_after_milli, reason, metadata, idempotency_key) VALUES (?, ?, 'u', ?, ?, 0, 'seed', ?, ?)",
        )
        .bind(crypto.randomUUID(), ws, type, amount, metadata, key)
        .run();
    // Paid: a verified order's own top-up, and a paid plan refill.
    await insert(WS_A, "topup", 1000, "order:order_abc", JSON.stringify({ order_id: "order_abc", amount_paid: 1 }));
    await insert(WS_A, "topup", 1000, "plan-credits:pro.v2:order:order_def", JSON.stringify({ op: "grant" }));
    // Not paid: a free plan's period grant, an operator grant, an import, a refund, an `order:` row that is not the
    // order's own top-up (its metadata names another order, or none), a deduction, and the prefix in another case.
    await insert(WS_B, "topup", 1000, "plan-credits:free:3", JSON.stringify({ op: "grant" }));
    await insert(WS_B, "topup", 1000, "platform-grant:order:x", JSON.stringify({ op: "grant" }));
    await insert(WS_B, "topup", 1000, "import:abc:ws", "{}");
    await insert(WS_B, "topup", 1000, "ai:log:refund", JSON.stringify({ refunds: "ai:log" }));
    await insert(WS_B, "topup", 1000, "order:order_x", JSON.stringify({ order_id: "order_y" }));
    await insert(WS_B, "topup", 1000, "order:order_z", "not json");
    await insert(WS_B, "topup", 1000, "order:order_n", null);
    await insert(WS_B, "deduction", -1000, "order:order_d", JSON.stringify({ order_id: "order_d" }));
    await insert(WS_B, "topup", 1000, "ORDER:order_u", JSON.stringify({ order_id: "order_u" }));
    await insert(WS_B, "topup", 1000, "plan-credits:pro:order:", JSON.stringify({ op: "grant" }));
    await applyMigration(db, migration0005);
  });

  test("marks only the verified-payment rows, from their keys", async () => {
    expect(await paidFlags(WS_A)).toEqual({ "order:order_abc": 1, "plan-credits:pro.v2:order:order_def": 1 });
    expect(Object.values(await paidFlags(WS_B)).every((flag) => flag === 0)).toBe(true);
    expect(await walletCharger.hasPaid(db, WS_A)).toBe(true);
    expect(await walletCharger.hasPaid(db, WS_B)).toBe(false);
  });

  test("keeps every existing row and writer working: new rows default to unpaid", async () => {
    const before = (await db.prepare("SELECT COUNT(*) AS n FROM credit_ledger").first<{ n: number }>())!.n;
    expect(before).toBe(12);
    // A writer that names no `paid` column (as every writer before 0005 did) still inserts, as unpaid.
    await db
      .prepare(
        "INSERT INTO credit_ledger (id, workspace_id, user_id, type, amount_milli, balance_after_milli, reason, idempotency_key) VALUES (?, ?, 'u', 'topup', 1, 1, 'old writer', 'old')",
      )
      .bind(crypto.randomUUID(), WS_B)
      .run();
    expect((await paidFlags(WS_B)).old).toBe(0);
  });
});

describe("before migration 0005", () => {
  test("hasPaid fails rather than guessing (the gateway then treats the workspace as unpaid)", async () => {
    expect.hasAssertions();
    await drop();
    await migrateTo0004();
    await expect(walletCharger.hasPaid(db, WS_A)).rejects.toThrow(/paid/);
  });
});
