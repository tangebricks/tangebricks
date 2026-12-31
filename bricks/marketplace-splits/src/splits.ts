import { scoped, sha256HexString, type D1Like, type D1Statement } from "@tangebricks/sdk";

// Every change to a vendor's balance is one D1 batch, and no balance is read into JavaScript and written back. The rules
// are constraints in migration 0002: CHECK (available_cents >= 0) refuses an overdraw, and UNIQUE (workspace_id,
// idempotency_key) refuses a second use of a key. A violation rolls the whole batch back.

export type PayoutMethod = "stripe_connect" | "wise" | "manual";
/** `paid_out` is only on transactions from before 2.0.0; what was paid is in the payouts. */
export type TransactionStatus = "in_escrow" | "available" | "paid_out" | "refunded";
export type PayoutStatus = "processing" | "paid" | "failed";

export interface VendorContract {
  id: string;
  workspace_id: string;
  vendor_id: string;
  platform_fee_percent: number;
  escrow_days: number;
  payout_method: PayoutMethod;
  payout_destination: string | null;
  created_at: string;
}

export interface SplitTransaction {
  id: string;
  workspace_id: string;
  vendor_id: string;
  order_id: string;
  gross_amount_cents: number;
  platform_fee_cents: number;
  vendor_amount_cents: number;
  currency: string;
  status: TransactionStatus;
  available_at: string;
  created_at: string;
}

export interface VendorBalance {
  vendor_id: string;
  escrow_cents: number;
  available_cents: number;
  paid_out_cents: number;
  currency: string;
}

export interface PayoutRecord {
  id: string;
  workspace_id: string;
  vendor_id: string;
  amount_cents: number;
  currency: string;
  payout_method: string;
  status: PayoutStatus;
  created_at: string;
  completed_at: string | null;
}

export type SplitResult = { ok: true; transaction: SplitTransaction; duplicate: boolean } | { ok: false; code: "IDEMPOTENCY_KEY_REUSED"; error: string };

export type PayoutResult =
  | { ok: true; payout: PayoutRecord; duplicate: boolean }
  | { ok: false; code: "INSUFFICIENT_BALANCE" | "IDEMPOTENCY_KEY_REUSED" | "VENDOR_NOT_FOUND"; error: string };

export interface ProcessSplitInput {
  workspaceId: string;
  vendorId: string;
  orderId: string;
  grossAmountCents: number;
  currency?: string | undefined;
  idempotencyKey: string;
  /** Who asks: a key they used answers only them. Without it, the key is nobody's and answers whoever repeats the request. */
  userId?: string | undefined;
}

export interface RequestPayoutInput {
  workspaceId: string;
  vendorId: string;
  amountCents: number;
  currency?: string | undefined;
  idempotencyKey: string;
  /** Who asks: a key they used answers only them. Without it, the key is nobody's and answers whoever repeats the request. */
  userId?: string | undefined;
}

export interface SetContractInput {
  workspaceId: string;
  vendorId: string;
  platformFeePercent?: number;
  escrowDays?: number;
  payoutMethod?: PayoutMethod;
  payoutDestination?: string;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const isOverdraw = (error: unknown) => /CHECK constraint failed: available_cents >= 0/.test(errorText(error));
const isDuplicateSplit = (error: unknown) =>
  /UNIQUE constraint failed: split_transactions\.workspace_id, split_transactions\.idempotency_key/.test(errorText(error));
const isDuplicatePayout = (error: unknown) => /UNIQUE constraint failed: split_ledger\.workspace_id, split_ledger\.idempotency_key/.test(errorText(error));

const newId = (prefix: string) => `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;
const currencyOf = (currency = "usd") => currency.toLowerCase();

function requireKey(key: string): void {
  if (typeof key !== "string" || key.length === 0 || key.length > 128) throw new RangeError("idempotencyKey must be 1 to 128 characters");
}

/** What `key_owner` (migration 0003) holds for a caller; null when none is named. */
const keyOwner = async (workspaceId: string, key: string, userId: string | undefined) =>
  userId ? await sha256HexString(JSON.stringify([workspaceId, key, userId])) : null;
/** Whether a caller may get what was recorded under a key. A row without an owner answers everybody. */
const ownsKey = (recorded: string | null, owner: string | null) => recorded === null || recorded === owner;

const KEY_REUSED = { ok: false, code: "IDEMPOTENCY_KEY_REUSED", error: "This idempotency key was used for a different request" } as const;

/** A split_transactions row with its `escrow_state` column under the API's name, `status`. */
const TRANSACTION_COLUMNS =
  "id, workspace_id, vendor_id, order_id, gross_amount_cents, platform_fee_cents, vendor_amount_cents, currency, escrow_state AS status, available_at, created_at";

/** A split_payouts row with its `method` column under the API's name, `payout_method`. */
const PAYOUT_COLUMNS = "id, workspace_id, vendor_id, amount_cents, currency, method AS payout_method, status, created_at, completed_at";

export class MarketplaceSplitsService {
  private readonly db: D1Like;

  constructor(db: D1Like) {
    this.db = db;
  }

  /**
   * Sets or updates revenue share terms and payout configurations for a vendor.
   */
  async setVendorContract(input: SetContractInput): Promise<VendorContract> {
    const vendorId = input.vendorId.trim();
    const fee = input.platformFeePercent !== undefined ? Math.max(0, Math.min(100, input.platformFeePercent)) : 10.0;
    const escrowDays = input.escrowDays !== undefined ? Math.max(0, input.escrowDays) : 7;
    const method = input.payoutMethod || "stripe_connect";
    const dest = input.payoutDestination?.trim() || null;

    await this.db
      .prepare(
        `INSERT INTO split_contracts (id, workspace_id, vendor_id, platform_fee_percent, escrow_days, payout_method, payout_destination, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (workspace_id, vendor_id) DO UPDATE SET platform_fee_percent = excluded.platform_fee_percent,
           escrow_days = excluded.escrow_days, payout_method = excluded.payout_method, payout_destination = excluded.payout_destination`,
      )
      .bind(newId("scon"), input.workspaceId, vendorId, fee, escrowDays, method, dest, new Date().toISOString())
      .run();
    return this.getVendorContract(input.workspaceId, vendorId);
  }

  /** Whether this workspace knows the vendor: it has a contract or at least one split here. */
  async vendorExists(workspaceId: string, vendorId: string): Promise<boolean> {
    const db = scoped(this.db, workspaceId);
    const id = vendorId.trim();
    if (await db.first("split_contracts", "vendor_id = ?", [id])) return true;
    return (await db.first("split_transactions", "vendor_id = ?", [id])) !== null;
  }

  /**
   * The vendor's contract, or the default terms (id `default`) when none was set.
   */
  async getVendorContract(workspaceId: string, vendorId: string): Promise<VendorContract> {
    const row = await scoped(this.db, workspaceId).first<VendorContract>("split_contracts", "vendor_id = ?", [vendorId.trim()]);

    if (row) return row;

    // Default contract if not customized
    return {
      id: "default",
      workspace_id: workspaceId,
      vendor_id: vendorId.trim(),
      platform_fee_percent: 10.0,
      escrow_days: 7,
      payout_method: "stripe_connect",
      payout_destination: null,
      created_at: new Date().toISOString(),
    };
  }

  /**
   * The statements that move matured escrow into balances. They must run in one batch, in this order: each reads the
   * transactions still `in_escrow`, and the last one changes that.
   */
  private releaseStatements(workspaceId: string, nowIso: string, vendorId?: string): D1Statement[] {
    const matured = `t.escrow_state = 'in_escrow' AND t.available_at <= ?${vendorId === undefined ? "" : " AND t.vendor_id = ?"}`;
    const params = vendorId === undefined ? [workspaceId, nowIso] : [workspaceId, nowIso, vendorId];
    return [
      this.db
        .prepare(
          `INSERT INTO split_ledger (id, workspace_id, vendor_id, currency, type, amount_cents, balance_after_cents, transaction_id, idempotency_key, created_at)
           SELECT 'sled_' || lower(hex(randomblob(16))), t.workspace_id, t.vendor_id, t.currency, 'release', t.vendor_amount_cents,
             COALESCE(b.available_cents, 0) + SUM(t.vendor_amount_cents) OVER (PARTITION BY t.vendor_id, t.currency ORDER BY t.available_at, t.id),
             t.id, 'release:' || t.id, ?
           FROM split_transactions t
           LEFT JOIN split_balances b ON b.workspace_id = t.workspace_id AND b.vendor_id = t.vendor_id AND b.currency = t.currency
           WHERE t.workspace_id = ? AND ${matured}`,
        )
        .bind(nowIso, ...params),
      this.db
        .prepare(
          `INSERT INTO split_balances (workspace_id, vendor_id, currency, available_cents)
           SELECT t.workspace_id, t.vendor_id, t.currency, SUM(t.vendor_amount_cents) FROM split_transactions t
           WHERE t.workspace_id = ? AND ${matured} GROUP BY t.workspace_id, t.vendor_id, t.currency
           ON CONFLICT (workspace_id, vendor_id, currency) DO UPDATE SET available_cents = available_cents + excluded.available_cents`,
        )
        .bind(...params),
      this.db.prepare(`UPDATE split_transactions AS t SET escrow_state = 'available' WHERE t.workspace_id = ? AND ${matured}`).bind(...params),
    ];
  }

  /**
   * Splits an incoming payment between platform and vendor, once per key. The vendor's share is held in escrow; with no
   * escrow days it is released to the balance in the same batch.
   */
  async processSplit(input: ProcessSplitInput): Promise<SplitResult> {
    const { grossAmountCents, idempotencyKey } = input;
    const workspaceId = input.workspaceId;
    requireKey(idempotencyKey);
    if (!Number.isSafeInteger(grossAmountCents) || grossAmountCents < 0) throw new RangeError("grossAmountCents must be a whole number, zero or more");
    const vendorId = input.vendorId.trim();
    const orderId = input.orderId.trim();
    const currency = currencyOf(input.currency);
    const contract = await this.getVendorContract(workspaceId, vendorId);
    const owner = await keyOwner(workspaceId, idempotencyKey, input.userId);

    const platformFeeCents = Math.round(grossAmountCents * (contract.platform_fee_percent / 100));
    const now = new Date();
    const nowIso = now.toISOString();
    const availableAt = new Date(now.getTime() + contract.escrow_days * 86400 * 1000).toISOString();

    const insert = this.db
      .prepare(
        `INSERT INTO split_transactions (id, workspace_id, vendor_id, order_id, gross_amount_cents, platform_fee_cents, vendor_amount_cents, currency, escrow_state, available_at, created_at, idempotency_key, key_owner)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'in_escrow', ?, ?, ?, ?)`,
      )
      .bind(
        newId("stx"),
        workspaceId,
        vendorId,
        orderId,
        grossAmountCents,
        platformFeeCents,
        grossAmountCents - platformFeeCents,
        currency,
        availableAt,
        nowIso,
        idempotencyKey,
        owner,
      );

    let duplicate = false;
    try {
      await this.db.batch(contract.escrow_days === 0 ? [insert, ...this.releaseStatements(workspaceId, nowIso, vendorId)] : [insert]);
    } catch (error) {
      if (!isDuplicateSplit(error)) throw error;
      duplicate = true;
    }

    const row = await scoped(this.db, workspaceId)
      .raw(`SELECT ${TRANSACTION_COLUMNS}, key_owner FROM split_transactions WHERE workspace_id = ? AND idempotency_key = ?`, [workspaceId, idempotencyKey])
      .first<SplitTransaction & { key_owner: string | null }>();
    if (!row) throw new Error("the recorded split was not found");
    const { key_owner: recorded, ...transaction } = row;
    const same =
      ownsKey(recorded, owner) &&
      transaction.vendor_id === vendorId &&
      transaction.order_id === orderId &&
      transaction.gross_amount_cents === grossAmountCents &&
      transaction.currency === currency;
    return same ? { ok: true, transaction, duplicate } : KEY_REUSED;
  }

  /** Moves matured escrow into the vendors' balances (one vendor, or the whole workspace) and returns how many splits it released. */
  async releaseMaturedEscrows(workspaceId: string, vendorId?: string): Promise<number> {
    const results = await this.db.batch(this.releaseStatements(workspaceId, new Date().toISOString(), vendorId?.trim()));
    return results[2]!.meta.changes;
  }

  /** A vendor's money in escrow, available and paid out, in one currency. */
  async getVendorBalance(workspaceId: string, vendorId: string, currency?: string): Promise<VendorBalance> {
    const id = vendorId.trim();
    const curr = currencyOf(currency);
    await this.releaseMaturedEscrows(workspaceId, id);
    const row = await this.db
      .prepare(
        `SELECT
           (SELECT COALESCE(SUM(vendor_amount_cents), 0) FROM split_transactions WHERE workspace_id = ? AND vendor_id = ? AND currency = ? AND escrow_state = 'in_escrow') AS escrow_cents,
           (SELECT COALESCE(SUM(available_cents), 0) FROM split_balances WHERE workspace_id = ? AND vendor_id = ? AND currency = ?) AS available_cents,
           (SELECT COALESCE(SUM(amount_cents), 0) FROM split_payouts WHERE workspace_id = ? AND vendor_id = ? AND currency = ? AND status <> 'failed') AS paid_out_cents`,
      )
      .bind(workspaceId, id, curr, workspaceId, id, curr, workspaceId, id, curr)
      .first<{ escrow_cents: number; available_cents: number; paid_out_cents: number }>();
    return { vendor_id: id, escrow_cents: row!.escrow_cents, available_cents: row!.available_cents, paid_out_cents: row!.paid_out_cents, currency: curr };
  }

  private payoutById(workspaceId: string, id: string): Promise<PayoutRecord | null> {
    return scoped(this.db, workspaceId)
      .raw(`SELECT ${PAYOUT_COLUMNS} FROM split_payouts WHERE workspace_id = ? AND id = ?`, [workspaceId, id])
      .first<PayoutRecord>();
  }

  /** The payout already made under `key`, a refusal when the key was used for a different one, or null when it is free. */
  private async earlierPayout(
    workspaceId: string,
    vendorId: string,
    amountCents: number,
    currency: string,
    key: string,
    owner: string | null,
  ): Promise<PayoutResult | null> {
    const db = scoped(this.db, workspaceId);
    const entry = await db.first<{ payout_id: string; key_owner: string | null }>("split_ledger", "idempotency_key = ?", [`payout:${key}`]);
    if (!entry) return null;
    if (!ownsKey(entry.key_owner, owner)) return KEY_REUSED;
    const payout = await this.payoutById(workspaceId, entry.payout_id);
    if (!payout || payout.vendor_id !== vendorId || payout.amount_cents !== amountCents || payout.currency !== currency) return KEY_REUSED;
    return { ok: true, payout, duplicate: true };
  }

  // px-stub: the payout is recorded as paid, but no payment provider is called; the money must be sent outside the app
  /** Takes a payout from the vendor's available balance and records it, once per key. */
  async requestPayout(input: RequestPayoutInput): Promise<PayoutResult> {
    const { amountCents, idempotencyKey } = input;
    const workspaceId = input.workspaceId;
    requireKey(idempotencyKey);
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0) throw new RangeError("amountCents must be a positive whole number");
    const vendorId = input.vendorId.trim();
    const currency = currencyOf(input.currency);

    if (!(await this.vendorExists(workspaceId, vendorId))) return { ok: false, code: "VENDOR_NOT_FOUND", error: "Vendor not found" };
    // First, so a retry is answered from its own payout even when the balance no longer covers it.
    const owner = await keyOwner(workspaceId, idempotencyKey, input.userId);
    const earlier = await this.earlierPayout(workspaceId, vendorId, amountCents, currency, idempotencyKey, owner);
    if (earlier) return earlier;

    const contract = await this.getVendorContract(workspaceId, vendorId);
    await this.releaseMaturedEscrows(workspaceId, vendorId);

    const payoutId = newId("pyt");
    const nowIso = new Date().toISOString();
    const balanceRow = "FROM split_balances WHERE workspace_id = ? AND vendor_id = ? AND currency = ?";
    const scope = [workspaceId, vendorId, currency];
    try {
      const [debit] = await this.db.batch([
        // Raises when the balance cannot cover the amount, which rolls the whole batch back.
        this.db
          .prepare("UPDATE split_balances SET available_cents = available_cents - ? WHERE workspace_id = ? AND vendor_id = ? AND currency = ?")
          .bind(amountCents, ...scope),
        // Both inserts read the balance row, so a vendor without one gets no payout and no ledger row.
        this.db
          .prepare(
            `INSERT INTO split_payouts (id, workspace_id, vendor_id, amount_cents, currency, method, status, created_at, completed_at)
             SELECT ?, workspace_id, vendor_id, ?, currency, ?, 'paid', ?, ? ${balanceRow}`,
          )
          .bind(payoutId, amountCents, contract.payout_method, nowIso, nowIso, ...scope),
        this.db
          .prepare(
            `INSERT INTO split_ledger (id, workspace_id, vendor_id, currency, type, amount_cents, balance_after_cents, payout_id, idempotency_key, created_at, key_owner)
             SELECT ?, workspace_id, vendor_id, currency, 'payout', ?, available_cents, ?, ?, ?, ? ${balanceRow}`,
          )
          .bind(newId("sled"), -amountCents, payoutId, `payout:${idempotencyKey}`, nowIso, owner, ...scope),
      ]);
      if (debit!.meta.changes === 0) return this.insufficient(workspaceId, vendorId, amountCents, currency);
    } catch (error) {
      if (!isOverdraw(error) && !isDuplicatePayout(error)) throw error;
      // The balance is checked before the key, so an overdraw may hide a retry whose first attempt just committed.
      const raced = await this.earlierPayout(workspaceId, vendorId, amountCents, currency, idempotencyKey, owner);
      if (raced) return raced;
      if (!isOverdraw(error)) throw error;
      return this.insufficient(workspaceId, vendorId, amountCents, currency);
    }

    const payout = await this.payoutById(workspaceId, payoutId);
    return { ok: true, payout: payout!, duplicate: false };
  }

  private async insufficient(workspaceId: string, vendorId: string, amountCents: number, currency: string): Promise<PayoutResult> {
    const { available_cents } = await this.getVendorBalance(workspaceId, vendorId, currency);
    return {
      ok: false,
      code: "INSUFFICIENT_BALANCE",
      error: `Insufficient available balance: requested ${amountCents} cents, available ${available_cents} cents`,
    };
  }

  /**
   * Lists past payout records: the workspace's, or one vendor's when a vendor id is given (a blank one has none).
   */
  async listPayouts(workspaceId: string, vendorId?: string): Promise<PayoutRecord[]> {
    const vendor = vendorId?.trim();
    const { results } = await scoped(this.db, workspaceId)
      .raw(
        `SELECT ${PAYOUT_COLUMNS} FROM split_payouts WHERE workspace_id = ? AND ${vendor === undefined ? "1 = 1" : "vendor_id = ?"} ORDER BY created_at DESC LIMIT 50`,
        vendor === undefined ? [workspaceId] : [workspaceId, vendor],
      )
      .all<PayoutRecord>();
    return results;
  }
}
