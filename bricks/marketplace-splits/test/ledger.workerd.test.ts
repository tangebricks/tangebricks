import { env } from "cloudflare:workers";
import { Hono, type MiddlewareHandler } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import { applyMigration, type D1Like } from "@tangebricks/sdk";
import m0001 from "../migrations/0001_marketplace_splits.sql?raw";
import m0002 from "../migrations/0002_payout_ledger.sql?raw";
import m0003 from "../migrations/0003_key_owner.sql?raw";
import { MarketplaceSplitsService, createMarketplaceSplitsRoutes } from "../src/index.ts";

// Issue #154: the money rules of payouts, in workerd with real D1.
const db = env.DB as D1Like;
const service = new MarketplaceSplitsService(db);
const WS = "ws_ledger";
const VENDOR = "vendor_1";
const TABLES = ["split_ledger", "split_balances", "split_payouts", "split_transactions", "split_contracts"];

/** Stands in for the identity and workspace middleware: the workspace and role come from request headers. */
const context: MiddlewareHandler = async (c, next) => {
  c.set("ctx", Object.freeze({ userId: "usr_1", workspaceId: c.req.header("x-workspace-id")!, role: c.req.header("x-test-role") ?? "owner" }));
  await next();
};
const app = new Hono();
app.use("*", context);
app.route("/", createMarketplaceSplitsRoutes());

const drop = async () => {
  for (const table of TABLES) await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
};
const count = async (table: string) => (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;
const paidTotal = async () => (await db.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS n FROM split_payouts").first<{ n: number }>())!.n;
const ledgerTotal = async () => (await db.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS n FROM split_ledger").first<{ n: number }>())!.n;
const available = async (vendorId = VENDOR, ws = WS) => (await service.getVendorBalance(ws, vendorId)).available_cents;

const contract = (escrowDays = 0, vendorId = VENDOR, ws = WS) => service.setVendorContract({ workspaceId: ws, vendorId, platformFeePercent: 0, escrowDays });
const split = (grossAmountCents: number, key: string, vendorId = VENDOR, ws = WS) =>
  service.processSplit({ workspaceId: ws, vendorId, orderId: key, grossAmountCents, idempotencyKey: key });
const payout = (amountCents: number, key: string, vendorId = VENDOR, ws = WS) =>
  service.requestPayout({ workspaceId: ws, vendorId, amountCents, idempotencyKey: key });
/** Every held split of the workspace reaches the end of its escrow. */
const mature = () => db.prepare("UPDATE split_transactions SET available_at = '2020-01-01T00:00:00.000Z'").run();

const send = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await app.request(
    path,
    {
      method,
      headers: { "Content-Type": "application/json", "x-workspace-id": WS, ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    { DB: db },
  );
  return { status: res.status, json: (await res.json()) as Record<string, any> };
};

beforeEach(async () => {
  await drop();
  await applyMigration(db, m0001);
  await applyMigration(db, m0002);
  await applyMigration(db, m0003);
});

describe("payouts under concurrency", () => {
  it("20 parallel payouts against one balance never pay more than the balance", async () => {
    await contract();
    await split(3000, "o1");
    await split(2000, "o2");
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => payout(1000, `p${i}`)));

    expect(results.filter((r) => r.ok)).toHaveLength(5);
    expect(results.filter((r) => !r.ok && r.code === "INSUFFICIENT_BALANCE")).toHaveLength(15);
    expect(await paidTotal()).toBe(5000);
    expect(await count("split_payouts")).toBe(5);
    expect(await available()).toBe(0);
    expect(await ledgerTotal()).toBe(0);
  });

  it("20 parallel POSTs with different keys pay at most the balance", async () => {
    await contract();
    await split(5000, "o1");
    const replies = await Promise.all(
      Array.from({ length: 20 }, (_, i) => send("POST", "/marketplace/payouts", { vendorId: VENDOR, amountCents: 1500 }, { "Idempotency-Key": `h${i}` })),
    );
    expect(replies.filter((r) => r.status === 201)).toHaveLength(3);
    expect(replies.filter((r) => r.status === 400 && r.json.error.code === "INSUFFICIENT_BALANCE")).toHaveLength(17);
    expect(await paidTotal()).toBe(4500);
    expect(await available()).toBe(500);
  });

  it("20 parallel requests with one key make one payout, also when it empties the balance", async () => {
    await contract();
    await split(1000, "o1");
    const results = await Promise.all(Array.from({ length: 20 }, () => payout(1000, "same")));
    expect(results.every((r) => r.ok)).toBe(true);
    expect(results.filter((r) => r.ok && !r.duplicate)).toHaveLength(1);
    expect(new Set(results.map((r) => (r.ok ? r.payout.id : "refused"))).size).toBe(1);
    expect(await paidTotal()).toBe(1000);
  });

  it("parallel balance reads and payouts release matured escrow once", async () => {
    await contract(7);
    await split(4000, "o1");
    await split(1000, "o2");
    expect(await available()).toBe(0);
    await mature();
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? available() : payout(1000, `p${i}`))));
    expect(results.filter((r) => typeof r === "object" && r.ok)).toHaveLength(5);
    expect(await paidTotal()).toBe(5000);
    expect(await available()).toBe(0);
    expect((await db.prepare("SELECT COUNT(*) AS n FROM split_ledger WHERE type = 'release'").first<{ n: number }>())!.n).toBe(2);
  });
});

describe("balances and keys", () => {
  it("a partial payout keeps the remainder available", async () => {
    await contract();
    await split(5000, "o1");
    expect(await payout(1200, "p1")).toMatchObject({ ok: true, payout: { amount_cents: 1200 } });
    expect(await service.getVendorBalance(WS, VENDOR)).toMatchObject({ available_cents: 3800, paid_out_cents: 1200, escrow_cents: 0 });
    expect(await payout(3800, "p2")).toMatchObject({ ok: true });
    expect(await available()).toBe(0);
  });

  it("the ledger records each change with the balance after it", async () => {
    await contract(7);
    await split(300, "o1");
    await split(200, "o2");
    await mature();
    await payout(100, "p1");
    const rows = (
      await db.prepare("SELECT type, amount_cents, balance_after_cents FROM split_ledger ORDER BY rowid").all<{
        type: string;
        amount_cents: number;
        balance_after_cents: number;
      }>()
    ).results;
    expect(rows.map((r) => r.type)).toEqual(["release", "release", "payout"]);
    expect(rows.map((r) => r.balance_after_cents).slice(1)).toEqual([500, 400]);
  });

  it("releasing a whole workspace credits each vendor and leaves other workspaces alone", async () => {
    await contract(7);
    await contract(7, "vendor_2");
    await contract(7, VENDOR, "ws_other");
    await split(100, "o1");
    await split(200, "o2", "vendor_2");
    await split(400, "o3", VENDOR, "ws_other");
    await mature();
    expect(await service.releaseMaturedEscrows(WS)).toBe(2);
    expect(await service.releaseMaturedEscrows(WS)).toBe(0);
    const rows = (await db.prepare("SELECT vendor_id, available_cents FROM split_balances ORDER BY vendor_id").all()).results;
    expect(rows).toEqual([
      { vendor_id: VENDOR, available_cents: 100 },
      { vendor_id: "vendor_2", available_cents: 200 },
    ]);
  });

  it("a key belongs to one workspace, and one currency never pays for another", async () => {
    await contract();
    await contract(0, VENDOR, "ws_other");
    await split(100, "same");
    expect(await split(100, "same", VENDOR, "ws_other")).toMatchObject({ ok: true, duplicate: false });
    expect(await payout(100, "p")).toMatchObject({ ok: true, duplicate: false });
    expect(await payout(100, "p", VENDOR, "ws_other")).toMatchObject({ ok: true, duplicate: false });
    await split(100, "again");
    expect(await service.requestPayout({ workspaceId: WS, vendorId: VENDOR, amountCents: 100, currency: "eur", idempotencyKey: "eur" })).toMatchObject({
      ok: false,
      code: "INSUFFICIENT_BALANCE",
    });
    expect(await available()).toBe(100);
  });

  it("a retried split is recorded once, and a key used for something else is refused", async () => {
    await contract();
    const results = await Promise.all(Array.from({ length: 10 }, () => split(500, "o1")));
    expect(results.filter((r) => r.ok && !r.duplicate)).toHaveLength(1);
    expect(await available()).toBe(500);
    expect(await split(501, "o1")).toMatchObject({ ok: false, code: "IDEMPOTENCY_KEY_REUSED" });

    await payout(100, "p1");
    expect(await payout(200, "p1")).toMatchObject({ ok: false, code: "IDEMPOTENCY_KEY_REUSED" });
    expect(await available()).toBe(400);
  });
});

describe("routes", () => {
  const WRITES: Array<[string, Record<string, unknown>, string]> = [
    ["/marketplace/contracts", { vendorId: "new" }, "contracts.manage"],
    ["/marketplace/splits", { vendorId: VENDOR, orderId: "o", grossAmountCents: 100, idempotencyKey: "k" }, "splits.record"],
    ["/marketplace/payouts", { vendorId: VENDOR, amountCents: 100, idempotencyKey: "k" }, "payouts.request"],
  ];

  it.each(WRITES)("POST %s refuses a plain member with 403 and writes nothing", async (path, body, permission) => {
    await contract();
    await split(100, "o1");
    const before = await Promise.all(TABLES.map(count));
    const refused = await send("POST", path, body, { "x-test-role": "member" });
    expect(refused).toMatchObject({ status: 403, json: { error: { code: "FORBIDDEN_PERMISSION" }, permission: `marketplace-splits/${permission}` } });
    expect(await Promise.all(TABLES.map(count))).toEqual(before);
    expect((await send("POST", path, body, { "x-test-role": "admin" })).status).toBe(201);
  });

  it("an unknown vendor is 404, including one that exists only in another workspace", async () => {
    await contract(0, "theirs", "ws_other");
    for (const vendorId of ["nobody", "theirs"]) {
      for (const reply of [
        await send("GET", `/marketplace/contracts/${vendorId}`),
        await send("GET", `/marketplace/balances/${vendorId}`),
        await send("POST", "/marketplace/payouts", { vendorId, amountCents: 1, idempotencyKey: "k" }),
      ]) {
        expect(reply).toMatchObject({ status: 404, json: { error: { code: "VENDOR_NOT_FOUND" } } });
      }
    }
  });

  it("a vendor known only from a split has the default terms and a balance", async () => {
    await split(1000, "o1", "walk-in");
    expect((await send("GET", "/marketplace/contracts/walk-in")).json.contract).toMatchObject({ id: "default", platform_fee_percent: 10 });
    expect((await send("GET", "/marketplace/balances/walk-in")).json.balance).toMatchObject({ escrow_cents: 900, available_cents: 0 });
  });

  it("splits and payouts need one idempotency key; a retry answers 200 with the first result", async () => {
    await contract();
    const body = { vendorId: VENDOR, orderId: "o1", grossAmountCents: 1000 };
    expect(await send("POST", "/marketplace/splits", body)).toMatchObject({ status: 400, json: { error: { code: "IDEMPOTENCY_KEY_REQUIRED" } } });
    expect((await send("POST", "/marketplace/splits", { ...body, idempotencyKey: "a" }, { "Idempotency-Key": "b" })).status).toBe(400);
    const first = await send("POST", "/marketplace/splits", body, { "Idempotency-Key": "a" });
    const retry = await send("POST", "/marketplace/splits", { ...body, idempotencyKey: "a" });
    expect([first.status, retry.status]).toEqual([201, 200]);
    expect(retry.json).toEqual(first.json);
    expect(first.json.transaction).toMatchObject({ status: "available", vendor_amount_cents: 1000 });

    const pay = { vendorId: VENDOR, amountCents: 1000 };
    expect(await send("POST", "/marketplace/payouts", pay)).toMatchObject({ status: 400, json: { error: { code: "IDEMPOTENCY_KEY_REQUIRED" } } });
    const paid = await send("POST", "/marketplace/payouts", { ...pay, idempotencyKey: "p" });
    const again = await send("POST", "/marketplace/payouts", { ...pay, idempotencyKey: "p" });
    expect([paid.status, again.status]).toEqual([201, 200]);
    expect(again.json).toEqual(paid.json);
    expect((await send("POST", "/marketplace/payouts", { ...pay, amountCents: 1, idempotencyKey: "p" })).status).toBe(409);
  });

  it("setting a contract again keeps its id, also when two are set at once", async () => {
    const [a, b] = await Promise.all([contract(1), contract(2)]);
    expect(a.id).toBe(b.id);
    expect((await contract(3)).id).toBe(a.id);
    expect(await service.getVendorContract(WS, VENDOR)).toMatchObject({ id: a.id, escrow_days: 3 });
  });
});

describe("migration 0002 on a database written by 1.0.0", () => {
  const tx = (id: string, vendor: string, cents: number, status: string, currency = "usd") =>
    db
      .prepare(
        "INSERT INTO split_transactions (id, workspace_id, vendor_id, order_id, gross_amount_cents, platform_fee_cents, vendor_amount_cents, currency, status, available_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, '2020-01-01T00:00:00.000Z')",
      )
      .bind(id, WS, vendor, id, cents, cents, currency, status)
      .run();
  const paid = (id: string, vendor: string, cents: number, currency = "usd", status = "paid") =>
    db
      .prepare("INSERT INTO split_payouts (id, workspace_id, vendor_id, amount_cents, currency, payout_method, status) VALUES (?, ?, ?, ?, ?, 'manual', ?)")
      .bind(id, WS, vendor, cents, currency, status)
      .run();

  it("restores used-up remainders, nets off double payouts, and carries the rest over", async () => {
    await drop();
    await applyMigration(db, m0001);
    // partial: 1000 paid out of a 5000 split, which 1.0.0 marked paid_out whole; 700 more was still available.
    await tx("t1", "partial", 5000, "paid_out");
    await tx("t2", "partial", 700, "available");
    await paid("y1", "partial", 1000);
    // doubled: one 1000 split paid twice, and 5000 still available.
    await tx("t3", "doubled", 1000, "paid_out");
    await tx("t4", "doubled", 5000, "available");
    await paid("y2", "doubled", 1000);
    await paid("y3", "doubled", 1000);
    // overpaid: paid more than was ever released.
    await tx("t5", "overpaid", 1000, "paid_out");
    await paid("y4", "overpaid", 1000);
    await paid("y5", "overpaid", 1000);
    // held: escrow that has matured but was never released, and a refunded split.
    await tx("t6", "held", 900, "in_escrow");
    await tx("t7", "held", 400, "refunded");
    // euros: a currency of its own, and a failed payout that took nothing.
    await tx("t8", "partial", 250, "available", "eur");
    await paid("y6", "partial", 250, "eur", "failed");

    await applyMigration(db, m0002);
    await applyMigration(db, m0003);

    const opened = (await db.prepare("SELECT vendor_id, currency, available_cents FROM split_balances ORDER BY vendor_id, currency").all()).results;
    expect(opened).toEqual([
      { vendor_id: "doubled", currency: "usd", available_cents: 4000 },
      { vendor_id: "overpaid", currency: "usd", available_cents: 0 },
      { vendor_id: "partial", currency: "eur", available_cents: 250 },
      { vendor_id: "partial", currency: "usd", available_cents: 4700 },
    ]);
    const opening = (await db.prepare("SELECT type, amount_cents, balance_after_cents FROM split_ledger ORDER BY vendor_id, currency").all()).results;
    expect(opening).toEqual([4000, 0, 250, 4700].map((n) => ({ type: "opening", amount_cents: n, balance_after_cents: n })));

    // Reading a balance does not release the old transactions a second time; the held one is released once.
    expect(await service.getVendorBalance(WS, "partial")).toMatchObject({ available_cents: 4700, paid_out_cents: 1000 });
    expect(await available("held")).toBe(900);
    expect(await available("held")).toBe(900);
    expect(await payout(4700, "rest", "partial")).toMatchObject({ ok: true });
    expect(await payout(1, "more", "partial")).toMatchObject({ ok: false, code: "INSUFFICIENT_BALANCE" });
  });

  it("a 1.0.0 payout caught half way by the migration is refused, and its money stays available", async () => {
    await drop();
    await applyMigration(db, m0001);
    await tx("t1", "caught", 1000, "available");
    const mark = () => db.prepare("UPDATE split_transactions SET status = 'paid_out' WHERE workspace_id = ? AND id = 't1'").bind(WS).run();
    await mark();
    await applyMigration(db, m0002);
    await applyMigration(db, m0003);

    // What the old Worker sends next: more marks, or the payout row, its last statement.
    await expect(mark()).rejects.toThrow(/no such column/);
    await expect(paid("y1", "caught", 1000)).rejects.toThrow(/no column named payout_method/);
    expect(await service.getVendorBalance(WS, "caught")).toMatchObject({ available_cents: 1000, paid_out_cents: 0 });
    expect(await payout(1000, "retry", "caught")).toMatchObject({ ok: true, payout: { payout_method: "stripe_connect" } });
    expect(await service.listPayouts(WS, "caught")).toMatchObject([{ amount_cents: 1000, payout_method: "stripe_connect" }]);
  });
});
