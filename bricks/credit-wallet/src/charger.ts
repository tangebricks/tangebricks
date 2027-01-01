import { findWorkspaceState, hasWorkspaceRegistry, scoped } from "@tangebricks/sdk";
import { chargeAction, parseDefaultActionCosts } from "./costs.ts";
import type { ChargeActionResult } from "./costs.ts";
import { askCreditSource, useCreditSource } from "./credit-source.ts";
import type { CreditSource } from "./credit-source.ts";
import type { D1Like } from "./d1.ts";
import { VERIFIED_PAYMENT_TOPUP, createWallet } from "./wallet.ts";

/**
 * Story 1.13: the small billing surface other bricks are handed through the assembler's `$capability` route option
 * (`credit-wallet.walletCharger`), so they can charge a workspace's wallet without importing this brick.
 *
 * It is the wallet's own atomic deduction and refund (story 0.7 / 0.9): one D1 batch each, refused by the database when
 * the wallet cannot cover a deduction, and recorded once per (workspace, idempotency key).
 *
 * Units (story 2.5): every amount is a whole number of thousandths of a credit ("milli-credits"); 1 credit is 1000.
 * The names say so (`milli`, `balanceAfterMilli`), so a caller written for whole credits fails to compile instead of
 * charging a thousandth of what it meant.
 *
 * A debit records the tag `op: "charger"`. Retried with a key that is already on the ledger, it takes nothing and answers
 * `{ ok: true, duplicate: true }` only when that row is a charger debit of the same amount; the wallet's deduction makes
 * that check itself, also when the balance left cannot cover a second one (it checks the balance before the key). A key
 * used for anything else (a route deduction, an action charge, a transfer, a top-up) is `IDEMPOTENCY_KEY_REUSED`.
 */
export type ChargeResult =
  | { ok: true; balanceAfterMilli: number; duplicate: boolean }
  | { ok: false; code: "INSUFFICIENT_CREDITS" | "WALLET_NOT_FOUND" | "IDEMPOTENCY_KEY_REUSED"; balanceMilli: number };

export type RefundResult =
  | { ok: true; balanceAfterMilli: number; duplicate: boolean; milli: number }
  | { ok: false; code: "WALLET_NOT_FOUND" | "NOTHING_TO_REFUND" | "IDEMPOTENCY_KEY_REUSED"; balanceMilli: number };

/** Story 2.6: the outcome of `grant`. Every refusal added nothing. */
export type GrantResult =
  | { ok: true; balanceAfterMilli: number; duplicate: boolean; opened: boolean }
  | { ok: false; code: "WALLET_NOT_FOUND" | "IDEMPOTENCY_KEY_REUSED"; balanceMilli: number };

/** Story 6.9: options of `grant`. */
export interface GrantOptions {
  /**
   * The credit was bought with a verified payment (for example a plan's refill after its verified webhook). The ledger
   * row is marked paid, and `hasPaid` answers true for the workspace from then on. Only pass it from code that has
   * verified the payment itself: free-plan and operator grants leave it out. A paid retry of a grant already on the
   * ledger is a duplicate as before, and marks that row paid (a row written by an older wallet, before the marker).
   */
  paid?: boolean;
}

export interface ChargeActionOptions {
  /** Recorded on the ledger row. Default "system". */
  userId?: string;
  /** Costs that apply when the workspace has no row of its own: the `defaultActionCosts` setting's text, or a parsed map. */
  defaultCosts?: string | ReadonlyMap<string, number>;
}

export interface WalletCharger {
  /**
   * The workspace's balance in thousandths of a credit; 0 when it has no wallet yet. With `neededMilli`, a balance below it is
   * read again after the app's credit source was asked for what is due (`useCreditSource`), as a debit does before it refuses.
   */
  balanceMilli(db: D1Like, workspaceId: string, neededMilli?: number): Promise<number>;
  /**
   * Sets the function that adds the credits a workspace has a right to but not yet in its wallet (subscription-plans: this
   * month's plan credits). The wallet calls it when a charge finds too little, and for `GET /wallet`. One per Worker; the last wins.
   */
  useCreditSource(source: CreditSource | undefined): void;
  /**
   * Takes `milli` (a positive whole number of thousandths) once for `idempotencyKey`; `userId` is recorded on the ledger row.
   * Story 2.9: `metadata` (a plain JSON object) is merged into the row's metadata. The operation tag wins over a key of the
   * same name, and metadata plays no part in deciding whether a retry is the same operation.
   */
  debit(
    db: D1Like,
    workspaceId: string,
    milli: number,
    idempotencyKey: string,
    reason: string,
    userId?: string,
    metadata?: Record<string, unknown>,
  ): Promise<ChargeResult>;
  /**
   * Gives back up to `milli` of the deduction recorded under `againstKey`, once for `idempotencyKey` (a key of its own).
   * Nothing is refunded (`NOTHING_TO_REFUND`) unless that deduction is on the ledger, and never more than it took, so
   * it is safe to call when it is unknown whether the deduction committed.
   */
  refund(
    db: D1Like,
    workspaceId: string,
    milli: number,
    idempotencyKey: string,
    againstKey: string,
    reason: string,
    userId?: string,
    /** Story 2.9: merged into the row's metadata; `refunds` (the deduction's key) wins over a key of the same name. */
    metadata?: Record<string, unknown>,
  ): Promise<RefundResult>;
  /** The ledger entry recorded under a key in this workspace, as thousandths moved, or null if none. */
  settled(db: D1Like, workspaceId: string, idempotencyKey: string): Promise<{ milli: number; type: "deduction" | "topup" } | null>;
  /**
   * Story 2.5: takes the workspace's cost for `action` times `quantity` (1 to 10000), once for `idempotencyKey`.
   * UNKNOWN_ACTION when neither the workspace nor `options.defaultCosts` prices the action.
   */
  chargeAction(
    db: D1Like,
    workspaceId: string,
    action: string,
    quantity: number,
    idempotencyKey: string,
    reason: string,
    options?: ChargeActionOptions,
  ): Promise<ChargeActionResult>;
  /**
   * Story 2.6: adds `milli` (a positive whole number of thousandths) to the workspace's wallet once for `idempotencyKey`,
   * as a top-up tagged `op: "grant"`. A retry is `duplicate: true` only when the row under the key is a grant of the
   * same amount; a key used for anything else is `IDEMPOTENCY_KEY_REUSED`. A workspace with no wallet gets one opened
   * only when it is live (in the workspace registry and not suspended); otherwise, and with no registry, the answer is
   * `WALLET_NOT_FOUND`. Story 2.9: `metadata` is merged into the row's metadata as for `debit` (the `op` tag wins).
   * Story 6.9: `options.paid` marks the credit as bought with a verified payment (see `hasPaid`).
   */
  grant(
    db: D1Like,
    workspaceId: string,
    milli: number,
    idempotencyKey: string,
    reason: string,
    userId?: string,
    metadata?: Record<string, unknown>,
    options?: GrantOptions,
  ): Promise<GrantResult>;
  /**
   * Story 6.9: whether the workspace has ever been credited by a verified payment: at least one ledger row marked paid.
   * The wallet's verified-order top-ups (`order:<id>`) and grants made with `{ paid: true }` (subscription-plans' refill
   * after a verified plan payment, `plan-credits:<plan>:order:<id>`) are paid; free-plan grants, operator grants,
   * refunds, imported balances and transfers are not. It never becomes false again: a paid workspace that spends or
   * transfers everything is still one that has paid.
   */
  hasPaid(db: D1Like, workspaceId: string): Promise<boolean>;
  /**
   * Story 6.9 (review M1): records that a verified payment was applied to the workspace, once per `key`, for a payment
   * that credits nothing (a paid plan with no plan credits). No ledger row is written. Only call it from code that has
   * verified the payment itself.
   */
  markPaid(db: D1Like, workspaceId: string, key: string): Promise<void>;
}

function checkKey(idempotencyKey: string): void {
  if (typeof idempotencyKey !== "string" || idempotencyKey.length === 0 || idempotencyKey.length > 200) {
    throw new RangeError("idempotencyKey must be 1 to 200 characters");
  }
}

/** Story 2.9: the caller's extra ledger metadata, checked to be a plain JSON object (or absent). */
function checkMetadata(metadata: Record<string, unknown> | undefined): Record<string, unknown> {
  if (metadata === undefined) return {};
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) throw new RangeError("metadata must be a plain object");
  const text = JSON.stringify(metadata);
  if (text.length > 2000) throw new RangeError("metadata must be at most 2000 characters as JSON");
  return JSON.parse(text) as Record<string, unknown>;
}

async function settled(db: D1Like, workspaceId: string, idempotencyKey: string): Promise<{ milli: number; type: "deduction" | "topup" } | null> {
  checkKey(idempotencyKey);
  const row = await scoped(db, workspaceId).first<{ amount_milli: number; type: string }>("credit_ledger", "idempotency_key = ?", [idempotencyKey]);
  if (!row || (row.type !== "deduction" && row.type !== "topup")) return null;
  return { milli: Math.abs(row.amount_milli), type: row.type };
}

export const walletCharger: WalletCharger = Object.freeze({
  async balanceMilli(db: D1Like, workspaceId: string, neededMilli?: number): Promise<number> {
    const wallet = createWallet(db, undefined);
    const balance = (await wallet.getBalanceMilli(workspaceId)) ?? 0;
    if (neededMilli === undefined || balance >= neededMilli || !(await askCreditSource(db, workspaceId))) return balance;
    return (await wallet.getBalanceMilli(workspaceId)) ?? 0;
  },

  useCreditSource,

  async debit(
    db: D1Like,
    workspaceId: string,
    milli: number,
    idempotencyKey: string,
    reason: string,
    userId = "system",
    metadata?: Record<string, unknown>,
  ): Promise<ChargeResult> {
    checkKey(idempotencyKey);
    const extra = checkMetadata(metadata);
    const wallet = createWallet(db, undefined);
    // createWallet().deduct refuses an amount that is not a positive whole number of thousandths (RangeError).
    const result = await wallet.deduct({
      workspaceId,
      userId,
      amountMilli: milli,
      reason: reason.slice(0, 200) || "usage",
      metadata: extra,
      idempotencyKey,
      match: { op: "charger" },
    });
    if (result.ok) return { ok: true, balanceAfterMilli: result.balanceAfterMilli, duplicate: result.duplicate };
    // The wallet answers a committed retry of the same deduction (same amount) as a duplicate even when the balance left
    // cannot cover it again, and refuses a key used for anything else (story 2.5): never ok without a deduction.
    return {
      ok: false,
      code:
        result.reason === "insufficient_balance"
          ? "INSUFFICIENT_CREDITS"
          : result.reason === "idempotency_key_reused"
            ? "IDEMPOTENCY_KEY_REUSED"
            : "WALLET_NOT_FOUND",
      balanceMilli: result.balanceMilli ?? 0,
    };
  },

  async refund(
    db: D1Like,
    workspaceId: string,
    milli: number,
    idempotencyKey: string,
    againstKey: string,
    reason: string,
    userId = "system",
    metadata?: Record<string, unknown>,
  ): Promise<RefundResult> {
    checkKey(idempotencyKey);
    const extra = checkMetadata(metadata);
    if (!Number.isSafeInteger(milli) || milli <= 0) throw new RangeError("milli must be a positive whole number of thousandths");
    const debited = await settled(db, workspaceId, againstKey);
    if (!debited || debited.type !== "deduction") return { ok: false, code: "NOTHING_TO_REFUND", balanceMilli: 0 };
    const amountMilli = Math.min(milli, debited.milli);
    const result = await createWallet(db, undefined).refund({
      workspaceId,
      userId,
      amountMilli,
      reason: reason.slice(0, 200) || "refund",
      metadata: { ...extra, refunds: againstKey },
      idempotencyKey,
    });
    if (result.ok) return { ok: true, balanceAfterMilli: result.balanceAfterMilli, duplicate: result.duplicate, milli: amountMilli };
    if (result.reason === "idempotency_key_reused") return { ok: false, code: "IDEMPOTENCY_KEY_REUSED", balanceMilli: 0 };
    return { ok: false, code: "WALLET_NOT_FOUND", balanceMilli: 0 };
  },

  settled,

  async hasPaid(db: D1Like, workspaceId: string): Promise<boolean> {
    if (typeof workspaceId !== "string" || workspaceId.length === 0) return false;
    // Index-backed reads only (the paid-row index, the marks table's key, and the ledger's (workspace, key) index for the
    // two prefixes), never a scan of the workspace's whole ledger.
    const row = await db
      .prepare(
        "SELECT EXISTS (SELECT 1 FROM credit_paid_marks WHERE workspace_id = ?) " +
          "OR EXISTS (SELECT 1 FROM credit_ledger WHERE workspace_id = ? AND paid = 1) " +
          `OR EXISTS (SELECT 1 FROM credit_ledger WHERE workspace_id = ? AND ${VERIFIED_PAYMENT_TOPUP}) AS paid`,
      )
      .bind(workspaceId, workspaceId, workspaceId)
      .first<{ paid: number }>();
    return row?.paid === 1;
  },

  async markPaid(db: D1Like, workspaceId: string, key: string): Promise<void> {
    checkKey(key);
    if (typeof workspaceId !== "string" || workspaceId.length === 0) throw new RangeError("workspaceId is required");
    await db.prepare("INSERT OR IGNORE INTO credit_paid_marks (workspace_id, mark_key) VALUES (?, ?)").bind(workspaceId, key).run();
  },

  async grant(
    db: D1Like,
    workspaceId: string,
    milli: number,
    idempotencyKey: string,
    reason: string,
    userId = "system",
    metadata?: Record<string, unknown>,
    options: GrantOptions = {},
  ): Promise<GrantResult> {
    checkKey(idempotencyKey);
    const extra = checkMetadata(metadata);
    const paid = options.paid === true;
    if (!Number.isSafeInteger(milli) || milli <= 0) throw new RangeError("milli must be a positive whole number of thousandths");
    const wallet = createWallet(db, undefined);
    let opened = false;
    if ((await wallet.getBalanceMilli(workspaceId)) === null) {
      // A wallet is opened for a live workspace only: one the registry knows and that is not suspended.
      const registry = await hasWorkspaceRegistry(db);
      const state = registry ? await findWorkspaceState(db, workspaceId) : null;
      if (!state || state.suspended) return { ok: false, code: "WALLET_NOT_FOUND", balanceMilli: 0 };
      await wallet.openWallet(workspaceId);
      opened = true;
    }
    const result = await wallet.refund({
      workspaceId,
      userId,
      amountMilli: milli,
      reason: reason.slice(0, 200) || "grant",
      metadata: extra,
      idempotencyKey,
      match: { op: "grant" },
      paid,
    });
    // Story 6.9: a paid retry of a grant already on the ledger (one written before the marker existed, say) marks that
    // row paid. It changes no amount or balance, only the marker, and only on this workspace's grant under this key.
    if (result.ok && result.duplicate && paid) {
      await scoped(db, workspaceId).update("credit_ledger", { paid: 1 }, "idempotency_key = ? AND type = 'topup' AND paid = 0", [idempotencyKey]);
    }
    if (result.ok) return { ok: true, balanceAfterMilli: result.balanceAfterMilli, duplicate: result.duplicate, opened };
    if (result.reason === "idempotency_key_reused") return { ok: false, code: "IDEMPOTENCY_KEY_REUSED", balanceMilli: 0 };
    return { ok: false, code: "WALLET_NOT_FOUND", balanceMilli: 0 };
  },

  async chargeAction(
    db: D1Like,
    workspaceId: string,
    action: string,
    quantity: number,
    idempotencyKey: string,
    reason: string,
    options: ChargeActionOptions = {},
  ): Promise<ChargeActionResult> {
    checkKey(idempotencyKey);
    const defaults = typeof options.defaultCosts === "string" ? parseDefaultActionCosts(options.defaultCosts) : options.defaultCosts;
    return chargeAction(db, workspaceId, {
      userId: options.userId ?? "system",
      action,
      quantity,
      idempotencyKey,
      reason,
      ...(defaults ? { defaults } : {}),
    });
  },
});
