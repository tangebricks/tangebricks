import type { D1Like } from "@tangebricks/sdk";
import { hasWorkspaceRegistry, scoped, systemScope } from "@tangebricks/sdk";

/**
 * Story 1.20: plan credits. A plan (tier) grants a number of whole credits to the workspace's wallet once per credit
 * period. The wallet is reached only through credit-wallet's `walletCharger`, handed to this brick by the assembler
 * (`$capability: credit-wallet.walletCharger`), so this brick never imports credit-wallet or reads its tables.
 *
 * Once per period is the ledger's guarantee: each grant uses the per-workspace idempotency key
 * `plan-credits:<plan_id>:<period index>`, so a retry, a concurrent read or a sweep that grants the same period again
 * adds nothing. `sub_subscriptions.credits_granted_period` only spares the sweep from rescanning.
 */

/**
 * The part of credit-wallet's `walletCharger` this brick uses (structurally typed: no import of credit-wallet). Story
 * 6.9: a paid period's refill passes `{ paid: true }`, so the wallet records that the workspace has paid; a wallet older
 * than credit-wallet 2.1.0 ignores the argument (the grant itself is unchanged).
 */
export interface PlanCreditCharger {
  grant(
    db: D1Like,
    workspaceId: string,
    milli: number,
    idempotencyKey: string,
    reason: string,
    userId?: string,
    metadata?: Record<string, unknown>,
    options?: { paid?: boolean },
  ): Promise<{ ok: true; duplicate: boolean } | { ok: false; code: string }>;
  /**
   * Story 6.9 (review M1): records a verified payment that credits nothing (a paid plan with no plan credits). Optional:
   * a wallet older than credit-wallet 2.1.0 has none, and then nothing is recorded.
   */
  markPaid?(db: D1Like, workspaceId: string, key: string): Promise<void>;
  /**
   * Takes the function the wallet calls before it refuses a charge (credit-source.ts). Optional: with an older wallet a new
   * workspace has its credits only after its plan was read.
   */
  useCreditSource?(source: (db: D1Like, workspaceId: string) => Promise<void>): void;
}

export type CreditPeriod = "month" | "year";

/**
 * Story 3.7: the part of audit-trail's `auditRecorder` capability this brick uses (structurally typed: no import of
 * audit-trail). Optional: with no audit brick enabled, grants and upgrades are still logged, only not audited.
 */
export interface PlanAuditRecorder {
  record(
    db: D1Like,
    workspaceId: string,
    entry: {
      actorId: string;
      actorType?: "user" | "system";
      action: string;
      targetType: string;
      targetId: string;
      metadata?: Record<string, unknown>;
    },
    options?: { dedupeKey?: string },
  ): Promise<unknown>;
}

export interface PlanCreditsConfig {
  /** credit-wallet's walletCharger; with none, nothing is granted. */
  charger?: PlanCreditCharger;
  /** Story 3.7: audit-trail's auditRecorder; each real grant and each paid upgrade is audited once through it. */
  auditRecorder?: PlanAuditRecorder;
  /** The `planCredits` setting: `"free:100,pro:1000"` (tier:whole credits, up to 20 entries); empty grants nothing. */
  planCredits?: string;
  /** The `creditPeriod` setting. Default "month". */
  creditPeriod?: CreditPeriod;
}

/** The `planCredits` setting's format (the manifest declares the same pattern). */
export const PLAN_CREDITS_PATTERN = /^(|[a-z0-9][a-z0-9_.-]{0,63}:[0-9]{1,9}(,[a-z0-9][a-z0-9_.-]{0,63}:[0-9]{1,9}){0,19})$/;

/** Parses the `planCredits` setting into whole credits by tier. The first entry for a tier wins. */
export function parsePlanCredits(spec: string | undefined): ReadonlyMap<string, number> {
  const credits = new Map<string, number>();
  if (spec === undefined || spec === "") return credits;
  if (!PLAN_CREDITS_PATTERN.test(spec))
    throw new RangeError(`planCredits: "${spec.slice(0, 80)}" is not tier:credits[,tier:credits] (for example free:100,pro:1000)`);
  for (const entry of spec.split(",")) {
    const colon = entry.lastIndexOf(":");
    const tier = entry.slice(0, colon);
    if (!credits.has(tier)) credits.set(tier, Number(entry.slice(colon + 1)));
  }
  return credits;
}

/** A stored timestamp (ISO 8601 or SQLite's `YYYY-MM-DD HH:MM:SS`, both UTC) as epoch milliseconds, or NaN. */
export function parseUtc(value: string): number {
  const sqlite = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(value);
  return Date.parse(sqlite ? `${value.replace(" ", "T")}Z` : value);
}

/**
 * The credit period `nowMs` falls in, counted from the subscription's `created_at` (UTC): whole months (or years)
 * elapsed. Period 0 starts at created_at; period 1 at the same day and time one month (year) later. A month that has no
 * such day starts the period on the next month's first day. A plan billed `one_time` always stays in period 0.
 */
export function creditPeriodIndex(createdAt: string, nowMs: number, period: CreditPeriod, billingInterval?: string): number {
  if (billingInterval === "one_time") return 0;
  const created = new Date(parseUtc(createdAt));
  const now = new Date(nowMs);
  if (Number.isNaN(created.getTime()) || Number.isNaN(now.getTime())) return 0;
  const msOfDay = (d: Date) => ((d.getUTCHours() * 60 + d.getUTCMinutes()) * 60 + d.getUTCSeconds()) * 1000 + d.getUTCMilliseconds();
  const inMonth = (d: Date) => d.getUTCDate() * 86_400_000 + msOfDay(d);
  let elapsed: number;
  if (period === "year") {
    elapsed = now.getUTCFullYear() - created.getUTCFullYear();
    const inYear = (d: Date) => d.getUTCMonth() * 32 * 86_400_000 + inMonth(d);
    if (inYear(now) < inYear(created)) elapsed -= 1;
  } else {
    elapsed = (now.getUTCFullYear() - created.getUTCFullYear()) * 12 + (now.getUTCMonth() - created.getUTCMonth());
    if (inMonth(now) < inMonth(created)) elapsed -= 1;
  }
  return Math.max(0, elapsed);
}

/** The ledger idempotency key for a plan's grant in a period (scoped to the workspace by the ledger). */
export function planCreditKey(planId: string, periodIndex: number): string {
  return `plan-credits:${planId}:${periodIndex}`;
}

/**
 * Story 3.7: the ledger key of a priced plan's credits for the period one verified payment bought. Scoped to the
 * workspace by the ledger, and unique per order, so a replayed or concurrent webhook grants once.
 */
export function paidPlanCreditKey(planId: string, orderId: string): string {
  return `plan-credits:${planId}:order:${orderId}`;
}

/** Story 6.9: the wallet's paid-mark key for a verified plan payment that granted no credits. */
export function paidPlanMarkKey(orderId: string): string {
  return `plan-order:${orderId}`;
}

/**
 * Story 3.7: writes one audit row through the optional auditRecorder, once per `dedupeKey` (a log line when the app has
 * no audit brick). Never fails the caller: the ledger row is the money record; the audit row is the trail, and a missing one is logged.
 */
export async function auditPlanEvent(
  db: D1Like,
  config: PlanCreditsConfig,
  workspaceId: string,
  action: string,
  targetId: string,
  metadata: Record<string, unknown>,
  dedupeKey: string,
): Promise<void> {
  if (!config.auditRecorder) {
    // No audit brick in this app: the log line is the trail.
    console.log(JSON.stringify({ brick: "subscription-plans", event: action, workspaceId, ...metadata }));
    return;
  }
  try {
    await config.auditRecorder.record(
      db,
      workspaceId,
      { actorId: "system", actorType: "system", action, targetType: "subscription", targetId, metadata },
      { dedupeKey },
    );
  } catch (error) {
    console.error(
      JSON.stringify({ brick: "subscription-plans", event: "plan_audit_error", action, message: error instanceof Error ? error.message : String(error) }),
    );
  }
}

/** What `grantPlanCredits` did. */
export type PlanCreditOutcome =
  | { status: "granted" | "already_granted"; period: number; milli: number }
  | { status: "skipped"; reason: "credits_off" | "not_active" | "no_credits_for_plan" | "priced_plan" }
  | { status: "wallet_not_found"; period: number };

export interface SubscriptionForCredits {
  workspace_id: string;
  plan_id: string;
  status: string;
  created_at: string;
  billing_interval?: string | null;
  /**
   * Story 3.7: the plan's price in the minor unit. A priced plan's credits are never granted here (on read or by the
   * sweep): only a verified payment grants them, once per paid order (`grantPaidPlanCredits`).
   */
  price_cents?: number | null;
  /** The period last granted for this plan (the marker); a grant for that same period is skipped without a charger call. */
  credits_granted_period?: number | null;
}

/**
 * Grants the subscription's plan credits for the period `nowMs` falls in, once. Only `active` and `trialing`
 * subscriptions are granted; a plan with no credits (or 0) in `planCredits` gets nothing. Story 3.7: nor does a priced
 * plan (price above zero): its credits come only with a verified payment. The grant always targets
 * `sub.workspace_id`, which callers take from the guard's resolved workspace or from the row being swept.
 *
 * A retry of a period already granted (`duplicate`) and a key already used with another amount (the setting changed
 * mid-period: `IDEMPOTENCY_KEY_REUSED`) both count as already granted, never as an error. Neither ever takes credits
 * away.
 */
export async function grantPlanCredits(db: D1Like, config: PlanCreditsConfig, sub: SubscriptionForCredits, nowMs: number): Promise<PlanCreditOutcome> {
  if (!config.charger || !config.planCredits) return { status: "skipped", reason: "credits_off" };
  if (sub.status !== "active" && sub.status !== "trialing") return { status: "skipped", reason: "not_active" };
  if ((sub.price_cents ?? 0) > 0) return { status: "skipped", reason: "priced_plan" };
  const credits = parsePlanCredits(config.planCredits).get(sub.plan_id) ?? 0;
  if (credits <= 0) return { status: "skipped", reason: "no_credits_for_plan" };
  const period = creditPeriodIndex(sub.created_at, nowMs, config.creditPeriod ?? "month", sub.billing_interval ?? undefined);
  const milli = credits * 1000;
  // The marker is only set after a real grant (or a duplicate of one) for this plan and period: nothing to do.
  if (sub.credits_granted_period === period) return { status: "already_granted", period, milli };
  const result = await config.charger.grant(
    db,
    sub.workspace_id,
    milli,
    planCreditKey(sub.plan_id, period),
    `plan credits: ${sub.plan_id} period ${period}`,
    "system",
  );
  if (!result.ok && result.code !== "IDEMPOTENCY_KEY_REUSED") return { status: "wallet_not_found", period };
  await markGranted(db, sub.workspace_id, sub.plan_id, period);
  const granted = result.ok && !result.duplicate;
  // Story 3.7: each real grant is audited once (the ledger key is the dedupe key).
  if (granted) {
    const key = planCreditKey(sub.plan_id, period);
    await auditPlanEvent(db, config, sub.workspace_id, "subscription.plan_credits_granted", sub.plan_id, { planId: sub.plan_id, period, milli, key }, key);
  }
  return { status: granted ? "granted" : "already_granted", period, milli };
}

/** The whole credits a payment for this plan brings by the settings as they are now; 0 with plan credits off. */
export const paidPlanCredits = (config: PlanCreditsConfig, planId: string): number =>
  config.charger && config.planCredits ? (parsePlanCredits(config.planCredits).get(planId) ?? 0) : 0;

/** Story 3.7: what `grantPaidPlanCredits` did for one applied order. */
export type PaidPlanCreditOutcome = "granted" | "already_granted" | "none" | "failed";

/**
 * Story 3.7: grants a priced plan's credits for the period one verified payment bought, once per order (ledger key
 * `plan-credits:<plan>:order:<orderId>`), then marks the order refilled. Called by the verified webhook right after the
 * upgrade is applied, again by a replayed webhook, and by the sweep for an applied order whose grant failed: every call
 * after the first grant is a ledger duplicate. A plan with no credits marks the order refilled and grants nothing. A
 * failed grant (no wallet can be opened yet) leaves the order unmarked, for a later retry. Story 14.38: the credits are the
 * ones stored with the order when its checkout started; an order without them (`credits` null) gets what the settings say now.
 */
export async function grantPaidPlanCredits(
  db: D1Like,
  config: PlanCreditsConfig,
  order: { order_id: string; workspace_id: string; plan_id: string; credits?: number | null },
  nowMs: number = Date.now(),
): Promise<PaidPlanCreditOutcome> {
  const credits = order.credits ?? paidPlanCredits(config, order.plan_id);
  // Credits were sold and the app has no wallet to put them in now: they stay due on the order.
  if (credits > 0 && !config.charger) return "failed";
  if (credits <= 0 || !config.charger) {
    // Story 6.9 (review M1): the payment still makes the workspace one that has paid. Before markRefilled, so a failure
    // leaves the order unrefilled and the sweep or a replayed webhook tries again; the mark is idempotent per order.
    if (typeof config.charger?.markPaid === "function") await config.charger.markPaid(db, order.workspace_id, paidPlanMarkKey(order.order_id));
    await markRefilled(db, order);
    return "none";
  }
  const milli = credits * 1000;
  const key = paidPlanCreditKey(order.plan_id, order.order_id);
  // Story 6.9: the credits were bought by a verified payment, so the wallet marks them paid.
  const result = await config.charger.grant(db, order.workspace_id, milli, key, `plan credits: ${order.plan_id} paid period`, "system", undefined, {
    paid: true,
  });
  if (!result.ok) {
    // No wallet can be opened yet, or the order's key is held by another operation (a reused key): nothing was granted.
    // The order stays unrefilled and the sweep tries it again after PLAN_CREDIT_RETRY_DELAY_MS.
    if (result.code === "IDEMPOTENCY_KEY_REUSED")
      console.error(JSON.stringify({ brick: "subscription-plans", event: "plan_refill_key_reused", workspaceId: order.workspace_id, key }));
    await refillLater(db, order, nowMs);
    return "failed";
  }
  await markRefilled(db, order);
  const granted = !result.duplicate;
  if (granted)
    await auditPlanEvent(
      db,
      config,
      order.workspace_id,
      "subscription.plan_credits_granted",
      order.plan_id,
      { planId: order.plan_id, milli, key, paid: true },
      key,
    );
  return granted ? "granted" : "already_granted";
}

/** Leaves an order whose credits are still due alone for PLAN_CREDIT_RETRY_DELAY_MS. */
async function refillLater(db: D1Like, order: { order_id: string; workspace_id: string }, nowMs: number): Promise<void> {
  await db
    .prepare("UPDATE sub_plan_orders SET refill_retry_after = ? WHERE order_id = ? AND workspace_id = ? AND refilled = 0")
    .bind(new Date(nowMs + PLAN_CREDIT_RETRY_DELAY_MS).toISOString(), order.order_id, order.workspace_id)
    .run();
}

async function markRefilled(db: D1Like, order: { order_id: string; workspace_id: string }): Promise<void> {
  await db
    .prepare("UPDATE sub_plan_orders SET refilled = 1 WHERE order_id = ? AND workspace_id = ? AND status = 'applied' AND refilled = 0")
    .bind(order.order_id, order.workspace_id)
    .run();
}

/**
 * Records that `period` is granted for the workspace's current plan, and clears any retry delay. Conditional, so a read
 * that finds the marker already there writes nothing.
 */
async function markGranted(db: D1Like, workspaceId: string, planId: string, period: number): Promise<void> {
  await scoped(db, workspaceId).update(
    "sub_subscriptions",
    { credits_granted_period: period, credits_retry_after: null },
    "plan_id = ? AND (credits_granted_period IS NOT ? OR credits_retry_after IS NOT NULL)",
    [planId, period],
  );
}

/** How long the sweep leaves a workspace whose grant failed before it tries again. */
export const PLAN_CREDIT_RETRY_DELAY_MS = 60 * 60 * 1000;

/** The sweep handles at most this many workspaces per run. */
export const PLAN_CREDIT_SWEEP_LIMIT = 50;

export interface PlanCreditSweepContext {
  controller?: { scheduledTime?: number; cron?: string };
  env: { DB: D1Like; [key: string]: unknown };
  ctx?: unknown;
  dueRows?: unknown[];
  /** The schedule's options, resolved by the assembler (story 1.20): the same settings and charger the routes get. */
  options?: PlanCreditsConfig;
}

export interface PlanCreditSweepResult {
  scanned: number;
  granted: number;
  alreadyGranted: number;
  failed: number;
  /** Story 3.7: applied paid orders whose credits this run granted (a grant that failed at the webhook, retried). */
  refills: number;
}

/** SQL: whole months (years) from created_at to the bound `now` (bound once per `?`), as SQLite computes them. */
const MONTHS_ELAPSED =
  "((CAST(strftime('%Y', ?) AS INTEGER) - CAST(strftime('%Y', s.created_at) AS INTEGER)) * 12" +
  " + (CAST(strftime('%m', ?) AS INTEGER) - CAST(strftime('%m', s.created_at) AS INTEGER))" +
  " - (strftime('%d%H%M%f', ?) < strftime('%d%H%M%f', s.created_at)))";
const YEARS_ELAPSED =
  "((CAST(strftime('%Y', ?) AS INTEGER) - CAST(strftime('%Y', s.created_at) AS INTEGER))" +
  " - (strftime('%m%d%H%M%f', ?) < strftime('%m%d%H%M%f', s.created_at)))";

/**
 * Story 1.20: the per-minute schedule. Grants the current period's plan credits to workspaces whose active or trialing
 * subscription, on a plan with credits, has not had them yet: at most PLAN_CREDIT_SWEEP_LIMIT per run, never granted
 * ones first, then the oldest subscriptions. It never creates a subscription (a workspace without one is provisioned,
 * and granted, the first time its plan is read or its wallet is short: credit-source.ts). A workspace whose grant fails (credit-wallet opens no wallet for a workspace
 * that is not live, and a suspended one gets none) is left unmarked and skipped for PLAN_CREDIT_RETRY_DELAY_MS, then tried again.
 */
export async function runPlanCreditSweep(context: PlanCreditSweepContext): Promise<PlanCreditSweepResult> {
  const result: PlanCreditSweepResult = { scanned: 0, granted: 0, alreadyGranted: 0, failed: 0, refills: 0 };
  const config = context.options ?? {};
  const tiers = [...parsePlanCredits(config.planCredits)].filter(([, credits]) => credits > 0).map(([tier]) => tier);
  if (!config.charger) return result;
  const db = context.env.DB;
  const nowMs = context.controller?.scheduledTime ?? Date.now();
  if (tiers.length === 0) {
    // Nothing for a free plan, but credits sold with an order before the setting changed are still due. Only those: an order
    // that stores none would be settled with 0 now, and this schedule leaves it due until the setting has credits again.
    result.refills = await retryPaidRefills(db, config, nowMs, true);
    return result;
  }
  const nowIso = new Date(nowMs).toISOString();
  const yearly = config.creditPeriod === "year";
  const elapsed = yearly ? YEARS_ELAPSED : MONTHS_ELAPSED;
  const nowBinds = yearly ? [nowIso, nowIso] : [nowIso, nowIso, nowIso];
  const rows = (
    await db
      .prepare(
        // tenant-lint: allow the platform schedule finds every workspace whose plan credits are due; each grant and update is then scoped to that row's own workspace
        "SELECT s.workspace_id, s.plan_id, s.status, s.created_at, p.billing_interval, p.price_cents FROM sub_subscriptions s LEFT JOIN sub_plans p ON p.id = s.plan_id " +
          // Story 3.7: a priced plan's credits come only with a verified payment, never from the sweep.
          `WHERE s.status IN ('active', 'trialing') AND COALESCE(p.price_cents, 0) = 0 AND s.plan_id IN (${tiers.map(() => "?").join(", ")}) ` +
          `AND (s.credits_granted_period IS NULL OR (COALESCE(p.billing_interval, 'month') <> 'one_time' AND s.credits_granted_period < ${elapsed})) ` +
          "AND (s.credits_retry_after IS NULL OR s.credits_retry_after <= ?) " +
          "ORDER BY COALESCE(s.credits_granted_period, -1) ASC, s.created_at ASC LIMIT ?",
      )
      .bind(...tiers, ...nowBinds, nowIso, PLAN_CREDIT_SWEEP_LIMIT)
      .all<SubscriptionForCredits>()
  ).results;
  const retryAt = new Date(nowMs + PLAN_CREDIT_RETRY_DELAY_MS).toISOString();
  // Only real grants are marked. A failed one (no wallet can be opened yet, or an error) is retried after a delay, so a
  // few such rows can never fill every run's window.
  const retryLater = (row: SubscriptionForCredits) =>
    scoped(db, row.workspace_id).update("sub_subscriptions", { credits_retry_after: retryAt }, "plan_id = ?", [row.plan_id]);
  const live = await liveWorkspaces(
    db,
    rows.map((row) => row.workspace_id),
  );
  for (const row of rows) {
    result.scanned += 1;
    try {
      // A suspended workspace gets nothing while it is, also when it has a wallet already.
      if (live && !live.has(row.workspace_id)) {
        result.failed += 1;
        await retryLater(row);
        continue;
      }
      const outcome = await grantPlanCredits(db, config, row, nowMs);
      if (outcome.status === "granted") result.granted += 1;
      else if (outcome.status === "already_granted") result.alreadyGranted += 1;
      else {
        result.failed += 1;
        await retryLater(row);
      }
    } catch (error) {
      result.failed += 1;
      console.error(
        JSON.stringify({ brick: "subscription-plans", event: "plan_credit_sweep_error", message: error instanceof Error ? error.message : String(error) }),
      );
      await retryLater(row).catch(() => {});
    }
  }
  result.refills = await retryPaidRefills(db, config, nowMs);
  return result;
}

/** Which of these workspaces exist and are not suspended, in one query for all; null in an app without a workspace registry. */
async function liveWorkspaces(db: D1Like, ids: string[]): Promise<Set<string> | null> {
  if (ids.length === 0 || !(await hasWorkspaceRegistry(db))) return null;
  const found = await systemScope(db, "plan credit sweep")
    .raw(`SELECT id FROM mw_workspaces WHERE suspended = 0 AND id IN (${ids.map(() => "?").join(", ")})`, ids)
    .all<{ id: string }>();
  return new Set(found.results.map((row) => row.id));
}

/**
 * Story 3.7: applied paid orders whose credits were not granted yet (the grant failed at the webhook: no wallet could
 * be opened then, or its key was taken). At most PLAN_CREDIT_SWEEP_LIMIT per run, never-tried first, then the oldest
 * retry time; an order whose grant fails waits PLAN_CREDIT_RETRY_DELAY_MS before the next try, so stuck orders (a
 * workspace that is gone) cannot fill every run's window. One that throws waits too, and the others go on. Each grant is keyed by its order, so a retry that races the
 * webhook's own retry still grants once.
 */
async function retryPaidRefills(db: D1Like, config: PlanCreditsConfig, nowMs: number, storedOnly = false): Promise<number> {
  let refills = 0;
  const failed = (error: unknown) =>
    console.error(
      JSON.stringify({ brick: "subscription-plans", event: "plan_refill_sweep_error", message: error instanceof Error ? error.message : String(error) }),
    );
  try {
    const orders = (
      await db
        .prepare(
          // tenant-lint: allow the platform schedule finds applied paid orders in every workspace whose credits are not granted yet; each grant and update is scoped to the row's own workspace
          "SELECT order_id, workspace_id, plan_id, credits FROM sub_plan_orders WHERE status = 'applied' AND refilled = 0 AND (? = 0 OR credits > 0) " +
            "AND (refill_retry_after IS NULL OR refill_retry_after <= ?) ORDER BY COALESCE(refill_retry_after, '') ASC, applied_at ASC LIMIT ?",
        )
        .bind(storedOnly ? 1 : 0, new Date(nowMs).toISOString(), PLAN_CREDIT_SWEEP_LIMIT)
        .all<{ order_id: string; workspace_id: string; plan_id: string; credits: number | null }>()
    ).results;
    for (const order of orders) {
      try {
        if ((await grantPaidPlanCredits(db, config, order, nowMs)) === "granted") refills += 1;
      } catch (error) {
        failed(error);
        await refillLater(db, order, nowMs).catch(() => {});
      }
    }
  } catch (error) {
    failed(error);
  }
  return refills;
}
