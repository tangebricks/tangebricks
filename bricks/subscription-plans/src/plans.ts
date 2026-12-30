import type { D1Like } from "@tangebricks/sdk";
import { scoped } from "@tangebricks/sdk";
import { grantPlanCredits } from "./credits.ts";
import type { PlanCreditsConfig } from "./credits.ts";
import { keepOfferedInterval } from "./plan-offer.ts";
import {
  accessEndsAt,
  baseCanceled,
  baseOf,
  comparePlans,
  factsUnchanged,
  isStopped,
  planInForce,
  planRowFrom,
  readBillingFacts,
  settlePlanRow,
  stoppedLink,
  storeRow,
  unlinkedRow,
} from "./plan-state.ts";
import type { BillingFacts, ManagedSubscriptionRow, SqlCondition } from "./plan-state.ts";

/** How often a write is tried again when another one was first. */
const WRITE_ATTEMPTS = 20;

export interface PlanFeatures {
  [key: string]: boolean | number | string;
}

export interface PlanRecord {
  id: string;
  name: string;
  price_cents: number;
  billing_interval: "month" | "year" | "one_time";
  features: PlanFeatures;
  created_at: string;
}

export interface SubscriptionRecord {
  workspace_id: string;
  plan_id: string;
  status: "active" | "past_due" | "canceled" | "trialing";
  current_period_end: string;
  cancel_at_period_end: boolean;
  /** Story 14.11 (beta): set only for a plan a provider subscription manages. */
  provider_subscription_id?: string | null;
  grace_ends_at?: string | null;
  past_due_since?: string | null;
  plan?: PlanRecord;
  created_at: string;
  updated_at: string;
}

/**
 * Story 14.12: a linked subscription cannot be ended in the app only, because the provider would go on charging. Thrown while the
 * provider has not ended it, for one this app started, and for any while `recurringSubscriptions` is on. The routes end it at the
 * provider then; host code can do the same, or ask the member to.
 */
export class SubscriptionManagedError extends Error {
  readonly code = "CANCEL_AT_PROVIDER" as const;
  /** The provider's ids of the subscriptions that have to be ended there first. */
  readonly subscriptions: readonly string[];
  constructor(subscriptions: readonly string[] = []) {
    super("CANCEL_AT_PROVIDER: the payment provider goes on charging for this subscription until it is canceled there");
    this.name = "SubscriptionManagedError";
    this.subscriptions = subscriptions;
  }
}

/**
 * Story 14.12: a cancel that takes effect now does not say which of several paid plans it means. Refused, because the same request sent
 * twice would end the first one and then the next. `NOT_IN_FORCE`: the plan paid once that was named is not in force (any more).
 */
export class CancelTargetError extends Error {
  readonly code: "CANCEL_TARGET_NEEDED" | "PLAN_NOT_IN_FORCE";
  /** The subscriptions that can be named. */
  readonly subscriptions: readonly string[];
  constructor(code: "CANCEL_TARGET_NEEDED" | "PLAN_NOT_IN_FORCE", subscriptions: readonly string[] = []) {
    super(`${code}: nothing was canceled`);
    this.name = "CancelTargetError";
    this.subscriptions = subscriptions;
    this.code = code;
  }
}

export class PlanService {
  /**
   * `credits` (story 1.20): the plan credit settings and credit-wallet's charger. With them, reading or creating a
   * subscription grants the current period's plan credits once (see credits.ts); without them nothing is granted.
   */
  private readonly db: D1Like;
  private readonly defaultTier: string;
  private readonly credits: PlanCreditsConfig;
  private readonly clock: () => number;
  private readonly recurring: boolean;

  /**
   * `clock` (story 14.11): what "now" is for the end of a plan; a schedule passes the time it was due. `recurring` (story
   * 14.12): the `recurringSubscriptions` setting is on.
   */
  constructor(db: D1Like, defaultTier = "free", credits: PlanCreditsConfig = {}, clock: () => number = Date.now, recurring = false) {
    this.recurring = recurring;
    this.db = db;
    this.defaultTier = defaultTier;
    this.credits = credits;
    this.clock = clock;
  }

  /** Story 1.20: with plan credits off nothing reads or writes the sweep's marker. */
  private get creditsOn(): boolean {
    return Boolean(this.credits.charger && this.credits.planCredits);
  }

  /**
   * Story 1.20: grants the current period's plan credits for the workspace's subscription, if any are due. Never fails
   * the caller: a grant that cannot be made is logged and retried by the next read or the schedule sweep.
   */
  private async grantCurrentPeriod(sub: {
    workspace_id: string;
    plan_id: string;
    status: string;
    created_at: string;
    plan?: PlanRecord | null;
    credits_granted_period?: number | null;
  }): Promise<void> {
    if (!this.credits.charger || !this.credits.planCredits) return;
    try {
      await grantPlanCredits(
        this.db,
        this.credits,
        { ...sub, billing_interval: sub.plan?.billing_interval ?? null, price_cents: sub.plan?.price_cents ?? 0 },
        Date.now(),
      );
    } catch (error) {
      console.error(
        JSON.stringify({ brick: "subscription-plans", event: "plan_credit_grant_error", message: error instanceof Error ? error.message : String(error) }),
      );
    }
  }

  /**
   * Defines a subscription plan with pricing and feature flags.
   */
  async createPlan(
    id: string,
    name: string,
    priceCents: number,
    billingInterval: "month" | "year" | "one_time",
    features: PlanFeatures = {},
  ): Promise<PlanRecord> {
    const planId = id.trim().toLowerCase();
    const planName = name.trim();
    const featuresJson = JSON.stringify(features);

    const write = this.db
      .prepare(
        `
      INSERT INTO sub_plans (id, name, price_cents, billing_interval, features_json)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET
        name = excluded.name,
        price_cents = excluded.price_cents,
        billing_interval = excluded.billing_interval,
        features_json = excluded.features_json
    `,
      )
      .bind(planId, planName, priceCents, billingInterval, featuresJson);
    await this.db.batch([keepOfferedInterval(this.db, planId, billingInterval), write]);

    return {
      id: planId,
      name: planName,
      price_cents: priceCents,
      billing_interval: billingInterval,
      features,
      created_at: new Date().toISOString(),
    };
  }

  /**
   * Lists all public plans.
   */
  async listPlans(): Promise<PlanRecord[]> {
    interface Row {
      id: string;
      name: string;
      price_cents: number;
      billing_interval: "month" | "year" | "one_time";
      features_json: string;
      created_at: string;
    }
    const rows = (
      await this.db.prepare("SELECT id, name, price_cents, billing_interval, features_json, created_at FROM sub_plans ORDER BY price_cents ASC").all<Row>()
    ).results;

    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      price_cents: r.price_cents,
      billing_interval: r.billing_interval,
      features: JSON.parse(r.features_json || "{}"),
      created_at: r.created_at,
    }));
  }

  /**
   * Retrieves plan details by ID.
   */
  async getPlan(planId: string): Promise<PlanRecord | null> {
    interface Row {
      id: string;
      name: string;
      price_cents: number;
      billing_interval: "month" | "year" | "one_time";
      features_json: string;
      created_at: string;
    }
    const row = await this.db
      .prepare("SELECT id, name, price_cents, billing_interval, features_json, created_at FROM sub_plans WHERE id = ?")
      .bind(planId.toLowerCase())
      .first<Row>();

    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      price_cents: row.price_cents,
      billing_interval: row.billing_interval,
      features: JSON.parse(row.features_json || "{}"),
      created_at: row.created_at,
    };
  }

  /**
   * Retrieves the current active subscription for a workspace, creating default free subscription if none exists.
   *
   * Story 3.7: a priced plan whose paid period has ended (its renewal was not paid, or it was set to cancel at period
   * end) falls back to the default tier here, on the first read after the end: the row is rewritten to the default tier
   * (active, ten years, not set to cancel) and the lapse is audited once. Every entitlement read goes through here
   * (`hasFeature`, `getQuota`, the entitlement middleware, `GET /subscriptions/current`), so a lapsed workspace is on the
   * default tier everywhere. Until the period ends, a plan set to cancel keeps its features.
   */
  async getSubscription(workspaceId: string, depth = 0): Promise<SubscriptionRecord> {
    interface SubRow extends ManagedSubscriptionRow {
      workspace_id: string;
      status: "active" | "past_due" | "canceled" | "trialing";
      created_at: string;
      updated_at: string;
      credits_granted_period?: number | null;
    }

    const sub = await scoped(this.db, workspaceId).first<SubRow>("sub_subscriptions");

    if (sub) {
      const plan = await this.getPlan(sub.plan_id);
      const linked = sub.provider_subscription_id !== null;
      // Past the paid period of a linked plan, another plan that is paid for goes before its grace period.
      const due = linked ? !(Date.parse(sub.current_period_end) > this.clock()) : plan !== null && plan.price_cents > 0 && !(accessEndsAt(sub) > this.clock());
      // Read again whoever moved it: another read of the same moment may have been first, or a renewal.
      if (due && depth < WRITE_ATTEMPTS && (await this.settle(workspaceId, sub))) return this.getSubscription(workspaceId, depth + 1);
      await this.grantCurrentPeriod({ ...sub, plan });
      return {
        workspace_id: sub.workspace_id,
        plan_id: sub.plan_id,
        status: sub.status,
        current_period_end: sub.current_period_end,
        cancel_at_period_end: sub.cancel_at_period_end === 1,
        ...(sub.provider_subscription_id
          ? { provider_subscription_id: sub.provider_subscription_id, grace_ends_at: sub.grace_ends_at, past_due_since: sub.past_due_since }
          : {}),
        plan: plan || undefined,
        created_at: sub.created_at,
        updated_at: sub.updated_at,
      };
    }

    return this.provisionDefault(workspaceId);
  }

  /**
   * Story 3.7: the default tier's plan, created as a free stub when missing. A priced default tier is refused: nothing
   * may put a workspace on a priced plan without a verified payment.
   */
  private async defaultPlanId(): Promise<string> {
    const planId = this.defaultTier.toLowerCase().trim();
    const plan = await this.getPlan(planId);
    if (!plan) await this.createPlan(planId, planId.toUpperCase(), 0, "month", {});
    else if (plan.price_cents > 0)
      throw new Error(`the default tier "${planId}" is a priced plan; a workspace is never put on a priced plan without a payment`);
    return planId;
  }

  /**
   * Story 3.7: moves a priced subscription whose access has ended to the default tier, unless it was renewed meanwhile.
   * Story 14.11: another plan the workspace has paid for takes over instead (plan-state.ts). True when the row may no longer be `seen`.
   */
  private settle(workspaceId: string, seen: ManagedSubscriptionRow): Promise<boolean> {
    return settlePlanRow(this.db, workspaceId, seen, { nowMs: this.clock(), defaultPlanId: () => this.defaultPlanId(), credits: this.credits });
  }

  /** The subscriptions the provider still charges for and that only the provider can end. */
  private liveLinks(facts: BillingFacts) {
    return facts.links.filter((link) => link.canceled_at === null && (this.recurring || link.started_here === 1));
  }

  /** Whether a cancel would end the plan in force now, and a repeat of it then another plan that is paid for or goes on. */
  private meansSeveral(facts: BillingFacts, live: BillingFacts["links"], immediately: boolean, nowMs: number): boolean {
    const row = facts.row;
    if (!row || !(this.recurring || facts.links.some((link) => link.started_here === 1))) return false;
    if (!planInForce(row, row.provider_subscription_id ? 1 : facts.basePrice, nowMs) || (row.provider_subscription_id === null && facts.basePrice <= 0))
      return false;
    if (!immediately && Date.parse(row.current_period_end) > nowMs) return false;
    const later = (iso: string | null) => iso !== null && Date.parse(iso) > nowMs;
    const others = facts.links.filter((link) => link.provider_subscription_id !== row.provider_subscription_id);
    const runs = others.some((link) => later(link.paid_through) && !(isStopped(link) && link.stopped_now === 1));
    return runs || others.some((link) => live.includes(link)) || (row.base_plan_id !== null && later(row.base_period_end));
  }

  /** The ids of `liveLinks`, in one query. */
  private async liveLinkIds(workspaceId: string): Promise<string[]> {
    const live = await this.db
      .prepare(
        "SELECT l.provider_subscription_id AS id FROM sub_provider_links l WHERE l.workspace_id = ? AND l.canceled_at IS NULL AND (? = 1 OR EXISTS (SELECT 1 FROM sub_subscription_starts c WHERE c.workspace_id = ? AND c.customer_id = l.customer_id))",
      )
      .bind(workspaceId, this.recurring ? 1 : 0, workspaceId)
      .all<{ id: string }>();
    return live.results.map((link) => link.id);
  }

  /** Story 14.12: whether a linked subscription is this workspace's. */
  async hasLink(workspaceId: string, subscriptionId: string): Promise<boolean> {
    const link = await this.db
      .prepare("SELECT 1 AS n FROM sub_provider_links WHERE workspace_id = ? AND provider_subscription_id = ?")
      .bind(workspaceId, subscriptionId)
      .first();
    return link !== null;
  }

  /** Story 14.12: the subscriptions the provider goes on charging for that are not among `these`. */
  async goesOnBeside(workspaceId: string, these: readonly string[]): Promise<string[]> {
    return (await this.liveLinkIds(workspaceId)).filter((id) => !these.includes(id));
  }

  /**
   * Story 14.11: records on the workspace's links that a member ended them here: one that is named, else all. It holds until
   * something new is paid for (plan-state.ts). There is no renewal to wait for, so access ends with the paid period.
   * One that was never paid only gets the time, which decides about a payment that is still on its way.
   */
  private stopLinks(workspaceId: string, immediately: boolean, only: string | null, condition: SqlCondition = { sql: "1 = 1", binds: [] }) {
    return this.db
      .prepare(
        "UPDATE sub_provider_links SET stopped_now = CASE WHEN stopped_period IS paid_through AND stopped_now = 1 THEN 1 ELSE ? END, stopped_period = paid_through, stopped_at = ?, access_ends_at = paid_through, " +
          `dunning_next_at = NULL, revision = revision + 1 WHERE workspace_id = ? AND provider_subscription_id = COALESCE(?, provider_subscription_id) AND ${condition.sql}`,
      )
      .bind(immediately ? 1 : 0, new Date(this.clock()).toISOString(), workspaceId, only, ...condition.binds);
  }

  /**
   * Provisions the default tier (ten years) for a workspace with no subscription row. Insert only (story 3.7): a row
   * another request wrote meanwhile, a concurrent first read or a verified paid upgrade, is never overwritten by the
   * default. The read that follows grants the default tier's credits, once.
   */
  private async provisionDefault(workspaceId: string): Promise<SubscriptionRecord> {
    // Auto-create a stub if the default plan does not exist yet; never a priced plan.
    const planId = await this.defaultPlanId();
    const now = new Date().toISOString();
    try {
      await scoped(this.db, workspaceId).insert("sub_subscriptions", {
        plan_id: planId,
        status: "active",
        current_period_end: new Date(Date.now() + 3650 * 86400 * 1000).toISOString(),
        cancel_at_period_end: 0,
        created_at: now,
        updated_at: now,
      });
    } catch (error) {
      if (!/UNIQUE|constraint/i.test(error instanceof Error ? error.message : String(error))) throw error;
    }
    if (!(await scoped(this.db, workspaceId).first("sub_subscriptions"))) throw new Error("the default subscription could not be provisioned");
    return this.getSubscription(workspaceId);
  }

  /**
   * True when the workspace is in a paid state: a stored subscription that is `active`, not scheduled to
   * cancel, whose current period has not ended, on a plan priced above zero. A default free subscription,
   * a lapsed one or one set to cancel is not a paid state.
   */
  async isPaid(workspaceId: string): Promise<boolean> {
    return (await this.paidSubscription(workspaceId)) !== null;
  }

  private async paidSubscription(workspaceId: string): Promise<{ plan_id: string } | null> {
    const sub = await scoped(this.db, workspaceId).first<{
      plan_id: string;
      status: string;
      current_period_end: string;
      cancel_at_period_end: number;
    }>("sub_subscriptions");
    if (!sub || sub.status !== "active" || sub.cancel_at_period_end === 1) return null;
    const periodEnd = Date.parse(sub.current_period_end);
    if (!Number.isFinite(periodEnd) || periodEnd <= Date.now()) return null;
    const plan = await this.getPlan(sub.plan_id);
    if (!plan || plan.price_cents <= 0) return null;
    return { plan_id: plan.id };
  }

  /**
   * A caller-requested plan switch (story 0.9, audit risk 14). It never takes a payment:
   * - a zero-price plan grants nothing paid and stays switchable;
   * - a priced plan needs a paid state, the same interval as the current paid plan, and a price that is not higher
   *   (`comparePlans`, story 14.25). Anything else needs a payment, so it is refused with 402; story 3.7:
   *   `POST /subscriptions/checkout` starts one, and only the verified webhook applies it;
   * - a switch between paid plans keeps the current period end and cancel flag: changing plan never renews, and
   *   (story 3.7) grants no credits, which a priced plan only gets with a verified payment.
   */
  async changePlan(
    workspaceId: string,
    planIdRaw: string,
    attempt = 1,
  ): Promise<
    | { ok: true; subscription: SubscriptionRecord }
    | { ok: false; status: 402; code: "PAYMENT_REQUIRED"; error: string }
    | { ok: false; status: 409; code: "PLAN_MANAGED_BY_PROVIDER"; error: string }
    | { ok: false; status: 404; code: "PLAN_NOT_FOUND"; error: string }
  > {
    const planId = planIdRaw.toLowerCase().trim();
    const target = await this.getPlan(planId);
    if (!target && planId !== this.defaultTier) {
      // Story 1.20: only a platform operator creates plans (POST /plans). A self-serve switch to a plan id that does not
      // exist would otherwise create it at price 0, and with plan credits on, grant that tier's credits.
      return {
        ok: false,
        status: 404,
        code: "PLAN_NOT_FOUND",
        error: `There is no plan "${planId}", so the plan was not changed.`,
      };
    }
    // Story 3.2: a switch to the plan the workspace is already on, active, not set to cancel and inside its period, is a
    // no-op. A retried request changes nothing: before, it renewed a free plan's period (cutting the default ten years
    // to thirty days) and reset the plan credit marker.
    const current = await scoped(this.db, workspaceId).first<{
      plan_id: string;
      status: string;
      cancel_at_period_end: number;
      current_period_end: string;
      provider_subscription_id: string | null;
    }>("sub_subscriptions");
    if (
      current &&
      current.plan_id === (target?.id ?? planId) &&
      current.status === "active" &&
      current.cancel_at_period_end === 0 &&
      Date.parse(current.current_period_end) > Date.now()
    ) {
      // Story 14.12: on the free plan already, but a subscription that is unpaid, or whose payment is on its way, goes on.
      const live = (target?.price_cents ?? 0) <= 0 ? await this.liveLinkIds(workspaceId) : [];
      if (live.length > 0) throw new SubscriptionManagedError(live);
      return { ok: true, subscription: await this.getSubscription(workspaceId) };
    }
    if (!target || target.price_cents <= 0) {
      return { ok: true, subscription: await this.subscribe(workspaceId, planId) };
    }
    const paid = await this.paidSubscription(workspaceId);
    if (paid && current?.provider_subscription_id) {
      // Story 14.11: the provider would go on charging for the plan that is linked, and its next payment would put it back.
      return {
        ok: false,
        status: 409,
        code: "PLAN_MANAGED_BY_PROVIDER",
        error:
          "A recurring subscription at the payment provider pays for this plan, so it can't be switched to another priced plan here. The plan was not changed.",
      };
    }
    if (!paid) {
      return {
        ok: false,
        status: 402,
        code: "PAYMENT_REQUIRED",
        error: `Switching to plan "${target.id}" needs a payment. Start one with POST /subscriptions/checkout; the plan changes only when the payment provider confirms it. The plan was not changed.`,
      };
    }
    // Only while the row and the links are still what was read: a payment applied meanwhile is never overwritten.
    const facts = await readBillingFacts(this.db, workspaceId);
    if (!facts.row || facts.row.provider_subscription_id !== null || facts.row.plan_id !== paid.plan_id) {
      if (attempt >= WRITE_ATTEMPTS) throw new Error("the plan kept changing; try again");
      return this.changePlan(workspaceId, planIdRaw, attempt + 1);
    }
    // Story 14.25: free only to a plan that is known not to be dearer. Both are compared as the owner sells them now, read in one
    // query, so that a price changed meanwhile is never compared with an old one.
    const prices = (
      await this.db
        .prepare("SELECT id, price_cents AS price, billing_interval AS interval FROM sub_plans WHERE id IN (?, ?)")
        .bind(target.id, paid.plan_id)
        .all<{ id: string; price: number; interval: string }>()
    ).results;
    const wanted = prices.find((plan) => plan.id === target.id);
    const held = prices.find((plan) => plan.id === paid.plan_id);
    if (!wanted || !held) throw new Error("the plan could not be read");
    const against = comparePlans(wanted, held);
    if (against === "dearer" || against === "unknown") {
      return {
        ok: false,
        status: 402,
        code: "PAYMENT_REQUIRED",
        error:
          against === "dearer"
            ? `Upgrading to plan "${target.id}" costs more than the current plan and needs a payment. Start one with POST /subscriptions/checkout; the plan changes only when the payment provider confirms it. The plan was not changed.`
            : `Plan "${target.id}" is not paid for over the same length of time as the current plan, so switching to it needs a payment. Start one with POST /subscriptions/checkout; the new plan starts at once when the payment provider confirms it, and the time left on the current plan is not carried over.${held.interval === "one_time" ? "" : " To use that time first, buy the new plan once the current one has ended."} The plan was not changed.`,
      };
    }
    // Story 14.11: a linked plan that is paid for and goes before the new choice takes over.
    const chosen = { ...facts.row, plan_id: target.id };
    const row = planRowFrom({ ...facts, row: chosen, basePrice: wanted.price, baseInterval: wanted.interval }, Date.now()) ?? chosen;
    // Story 1.20: the new plan's credits for this period are not granted yet (the ledger key still stops a repeat).
    const stored = await storeRow(this.db, workspaceId, row, Date.now(), factsUnchanged(workspaceId, facts), this.creditsOn).run();
    if (stored.meta.changes === 0) {
      if (attempt >= WRITE_ATTEMPTS) throw new Error("the plan kept changing; try again");
      return this.changePlan(workspaceId, planIdRaw, attempt + 1);
    }
    return { ok: true, subscription: await this.getSubscription(workspaceId) };
  }

  /**
   * Assigns or upgrades a workspace to a plan. Story 14.11: a free plan also stops the workspace's linked plans here, until a
   * later payment of one. A priced one does not: a linked plan that is paid for goes on beside it, and one
   * of the two is in force (plan-state.ts).
   */
  async subscribe(workspaceId: string, planIdRaw: string, durationDays = 30): Promise<SubscriptionRecord> {
    const planId = planIdRaw.toLowerCase().trim();
    let plan = await this.getPlan(planId);
    if (!plan) {
      // Auto-create stub if default plan doesn't exist yet
      plan = await this.createPlan(planId, planId.toUpperCase(), 0, "month", {});
    }

    const periodEnd = new Date(Date.now() + durationDays * 86400 * 1000).toISOString();
    const now = new Date().toISOString();
    let assigned = unlinkedRow(plan.id, periodEnd);
    let row = assigned;
    for (let attempt = 1; ; attempt += 1) {
      const facts = await readBillingFacts(this.db, workspaceId);
      const live = plan.price_cents <= 0 ? this.liveLinks(facts) : [];
      if (live.length > 0) throw new SubscriptionManagedError(live.map((link) => link.provider_subscription_id));
      const held = baseOf(facts.row);
      // Assigning the plan it has already goes on from there, for the question which of several paid plans came first.
      const renews = held?.plan_id === plan.id && planInForce(held, facts.basePrice);
      if (plan.price_cents > 0) assigned = { ...assigned, base_since: renews ? held.base_since : now };
      row = assigned;
      if (plan.price_cents > 0)
        row = planRowFrom({ ...facts, row: assigned, basePrice: plan.price_cents, baseInterval: plan.billing_interval }, Date.now()) ?? assigned;
      const statements = [storeRow(this.db, workspaceId, row, Date.now(), factsUnchanged(workspaceId, facts), this.creditsOn)];
      // Holds only if the statement before it stored the row and no link changed since they were read.
      if (plan.price_cents <= 0 && facts.links.length > 0)
        statements.push(this.stopLinks(workspaceId, true, null, factsUnchanged(workspaceId, { ...facts, row })));
      if (((await this.db.batch(statements))[0]?.meta.changes ?? 0) > 0) break;
      if (attempt >= WRITE_ATTEMPTS) throw new Error("the plan kept changing; try again");
    }
    if (row.provider_subscription_id !== null) return this.getSubscription(workspaceId);

    // The period is counted from the row's own created_at, which an existing subscription keeps.
    const stored = await scoped(this.db, workspaceId).first<{ created_at: string }>("sub_subscriptions");
    const createdAt = stored?.created_at ?? now;
    await this.grantCurrentPeriod({ workspace_id: workspaceId, plan_id: plan.id, status: "active", created_at: createdAt, plan });

    return {
      workspace_id: workspaceId,
      plan_id: plan.id,
      status: "active",
      current_period_end: periodEnd,
      cancel_at_period_end: false,
      plan,
      created_at: createdAt,
      updated_at: now,
    };
  }

  /**
   * Cancels a workspace's subscription (at period end or immediately). Another plan it has paid for takes over then. False
   * when nothing was canceled: there is none, or the plan that was in force when it was asked was replaced meanwhile by one
   * that was just paid for. Stored only while the plan and the links are still what was read, else read again. Throws when
   * it could not be stored.
   */
  async cancelSubscription(workspaceId: string, immediately = false): Promise<boolean> {
    return (await this.cancel(workspaceId, immediately)).canceled;
  }

  /**
   * `cancelSubscription`, and the subscriptions the provider goes on charging for beside the one that was meant. `only`
   * (story 14.12): the linked subscription that is meant, whichever plan is in force. `planId`: the plan paid once that is meant,
   * also underneath a linked one.
   * `strict`: one of them has to be named when several could be meant one after the other (CancelTargetError).
   */
  async cancel(
    workspaceId: string,
    immediately: boolean,
    only?: string,
    how: { planId?: string; strict?: boolean } = {},
  ): Promise<{ canceled: boolean; goesOn: string[] }> {
    let asked: ManagedSubscriptionRow | null = null;
    for (let attempt = 1; attempt <= WRITE_ATTEMPTS; attempt += 1) {
      const nowMs = this.clock();
      const facts = await readBillingFacts(this.db, workspaceId);
      if (!facts.row) return { canceled: false, goesOn: [] };
      asked ??= facts.row;
      const target: string | null = only ?? (how.planId === undefined ? asked.provider_subscription_id : null);
      // A plan paid once that is named may also run underneath a linked one.
      const named = how.planId === undefined ? null : baseOf(facts.row);
      if (only !== undefined && !facts.links.some((link) => link.provider_subscription_id === only)) return { canceled: false, goesOn: [] };
      const live = this.liveLinks(facts);
      if (how.planId !== undefined && !(named?.plan_id === how.planId && facts.basePrice > 0 && planInForce(named, facts.basePrice, nowMs)))
        throw new CancelTargetError("PLAN_NOT_IN_FORCE");
      if (how.strict && only === undefined && how.planId === undefined && this.meansSeveral(facts, live, immediately, nowMs))
        throw new CancelTargetError(
          "CANCEL_TARGET_NEEDED",
          facts.links
            .filter((link) => link.canceled_at === null || link.provider_subscription_id === facts.row?.provider_subscription_id)
            .map((link) => link.provider_subscription_id),
        );
      const goesOn = live.map((link) => link.provider_subscription_id).filter((id) => id !== target);
      const heldInForce = named !== null || (facts.basePrice > 0 && planInForce(facts.row, facts.basePrice, nowMs));
      const meant = target === null ? (heldInForce ? [] : live) : live.filter((link) => link.provider_subscription_id === target);
      if (meant.length > 0) throw new SubscriptionManagedError(meant.map((link) => link.provider_subscription_id));
      // On the free plan because the subscription is over: it was canceled, and the free plan is not what a repeat of that means.
      if (target === null && facts.basePrice <= 0 && facts.links.some((link) => this.recurring || link.started_here === 1)) return { canceled: true, goesOn };
      const holds = target === null ? baseOf(facts.row)?.plan_id : facts.links.find((link) => link.provider_subscription_id === target)?.paid_plan_id;
      if (only === undefined && holds !== (how.planId ?? asked.plan_id)) return { canceled: false, goesOn };
      const canceled = target === null ? baseCanceled(facts.row, immediately) : facts.row;
      const links = facts.links.map((link) => (link.provider_subscription_id === target ? stoppedLink(link, immediately, nowMs) : link));
      const row = planRowFrom({ ...facts, links, row: canceled }, nowMs) ?? canceled;
      const moved = row.provider_subscription_id !== facts.row.provider_subscription_id;
      const statements = [storeRow(this.db, workspaceId, row, nowMs, factsUnchanged(workspaceId, facts), this.creditsOn && moved)];
      // Holds only if the statement before it stored the row and no link changed since they were read.
      if (target !== null) statements.push(this.stopLinks(workspaceId, immediately, target, factsUnchanged(workspaceId, { ...facts, row })));
      if (((await this.db.batch(statements))[0]?.meta.changes ?? 0) === 0) continue;
      // Only the default tier is left to move to, when what was canceled had ended already; the next read would do the same.
      if (facts.links.length > 0) await this.settle(workspaceId, row);
      return { canceled: true, goesOn };
    }
    throw new Error("the plan kept changing; try again");
  }

  /**
   * Checks whether a specific feature is enabled for the workspace.
   */
  async hasFeature(workspaceId: string, featureKey: string): Promise<boolean> {
    const sub = await this.getSubscription(workspaceId);
    if (!sub.plan || !planInForce(sub, sub.plan.price_cents, this.clock())) return false;

    const val = sub.plan.features[featureKey];
    return val === true || (typeof val === "number" && val > 0);
  }

  /**
   * Retrieves numerical quota (e.g. max_members, storage_gb) for the workspace. Null when the plan has none, or
   * is not in force (canceled).
   */
  async getQuota(workspaceId: string, featureKey: string): Promise<number | null> {
    const sub = await this.getSubscription(workspaceId);
    if (!sub.plan || !planInForce(sub, sub.plan.price_cents, this.clock())) return null;
    const val = sub.plan.features[featureKey];
    return typeof val === "number" ? val : null;
  }
}
