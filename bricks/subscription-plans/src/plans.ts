import type { D1Like } from "@tangebricks/sdk";
import { scoped } from "@tangebricks/sdk";
import { auditPlanEvent, grantPlanCredits } from "./credits.ts";
import type { PlanCreditsConfig } from "./credits.ts";
import { accessEndsAt, planInForce } from "./past-due.ts";
import type { ProviderLinkRow } from "./past-due.ts";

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

export class PlanService {
  /**
   * `credits` (story 1.20): the plan credit settings and credit-wallet's charger. With them, reading or creating a
   * subscription grants the current period's plan credits once (see credits.ts); without them nothing is granted.
   */
  private readonly db: D1Like;
  private readonly defaultTier: string;
  private readonly credits: PlanCreditsConfig;
  private readonly clock: () => number;

  /** `clock` (story 14.11): what "now" is for the end of a plan; a schedule passes the time it was due. */
  constructor(db: D1Like, defaultTier = "free", credits: PlanCreditsConfig = {}, clock: () => number = Date.now) {
    this.db = db;
    this.defaultTier = defaultTier;
    this.credits = credits;
    this.clock = clock;
  }

  /** Story 1.20: clears the sweep's marker when plan credits are on (with them off nothing reads or writes it). */
  private resetCreditsMarker(): { credits_granted_period?: null } {
    return this.credits.charger && this.credits.planCredits ? { credits_granted_period: null } : {};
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

    await this.db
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
      .bind(planId, planName, priceCents, billingInterval, featuresJson)
      .run();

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
    interface SubRow {
      workspace_id: string;
      plan_id: string;
      status: "active" | "past_due" | "canceled" | "trialing";
      current_period_end: string;
      cancel_at_period_end: number;
      created_at: string;
      updated_at: string;
      credits_granted_period?: number | null;
      provider_subscription_id: string | null;
      grace_ends_at: string | null;
      past_due_since: string | null;
    }

    const sub = await scoped(this.db, workspaceId).first<SubRow>("sub_subscriptions");

    if (sub) {
      const plan = await this.getPlan(sub.plan_id);
      if (plan && plan.price_cents > 0 && !(accessEndsAt(sub) > this.clock()) && depth < 3) {
        await this.lapseToDefault(workspaceId, sub);
        return this.getSubscription(workspaceId, depth + 1);
      }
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
   * Story 3.7: moves a priced subscription whose access has ended to the default tier. Conditional on the row still
   * being that plan with that period end, so a renewal applied meanwhile is never undone.
   *
   * Story 14.11: a linked provider subscription that is paid for now takes over instead (a one-off plan ran while it was
   * paid). A plan that ended unpaid is marked on its link in the same batch, so the "plan ended" email is due.
   */
  private async lapseToDefault(
    workspaceId: string,
    sub: {
      plan_id: string;
      status: string;
      current_period_end: string;
      cancel_at_period_end: number;
      provider_subscription_id: string | null;
      grace_ends_at: string | null;
    },
  ): Promise<void> {
    const defaultPlan = await this.defaultPlanId();
    const nowMs = this.clock();
    const now = new Date(nowMs).toISOString();
    const paid = await this.db
      .prepare(
        "SELECT l.* FROM sub_provider_links l JOIN sub_plans p ON p.id = l.plan_id WHERE l.workspace_id = ? AND l.paid_through > ? AND l.provider_subscription_id IS NOT ? ORDER BY l.paid_through DESC LIMIT 1",
      )
      .bind(workspaceId, now, sub.provider_subscription_id)
      .first<ProviderLinkRow>();
    const same = "plan_id = ? AND status = ? AND current_period_end = ? AND cancel_at_period_end = ? AND provider_subscription_id IS ? AND grace_ends_at IS ?";
    const sameBinds = [workspaceId, sub.plan_id, sub.status, sub.current_period_end, sub.cancel_at_period_end, sub.provider_subscription_id, sub.grace_ends_at];
    const statements = [];
    if (!paid && sub.status === "past_due" && sub.provider_subscription_id && sub.cancel_at_period_end !== 1) {
      statements.push(
        this.db
          .prepare(
            "UPDATE sub_provider_links SET lapsed_period = paid_through, dunning_next_at = ?, revision = revision + 1 " +
              `WHERE provider_subscription_id = ? AND workspace_id = ? AND EXISTS (SELECT 1 FROM sub_subscriptions WHERE workspace_id = ? AND ${same})`,
          )
          .bind(now, sub.provider_subscription_id, workspaceId, ...sameBinds),
      );
    }
    const planId = paid?.plan_id ?? defaultPlan;
    statements.push(
      this.db
        .prepare(
          "UPDATE sub_subscriptions SET plan_id = ?, status = 'active', current_period_end = ?, cancel_at_period_end = 0, provider_subscription_id = ?, grace_ends_at = ?, " +
            `past_due_since = NULL, ${"credits_granted_period" in this.resetCreditsMarker() ? "credits_granted_period = NULL, " : ""}updated_at = ? WHERE workspace_id = ? AND ${same}` +
            // The link must still say what was read: a cancellation or payment applied meanwhile is read again.
            (paid ? " AND EXISTS (SELECT 1 FROM sub_provider_links WHERE provider_subscription_id = ? AND workspace_id = ? AND revision = ?)" : ""),
        )
        .bind(
          planId,
          paid?.paid_through ?? new Date(nowMs + 3650 * 86400 * 1000).toISOString(),
          paid?.provider_subscription_id ?? null,
          paid?.access_ends_at ?? null,
          now,
          ...sameBinds,
          ...(paid ? [paid.provider_subscription_id, workspaceId, paid.revision] : []),
        ),
    );
    const results = await this.db.batch(statements);
    if ((results[results.length - 1]?.meta.changes ?? 0) > 0) {
      await auditPlanEvent(
        this.db,
        this.credits,
        workspaceId,
        "subscription.plan_lapsed",
        sub.plan_id,
        { planId: sub.plan_id, periodEnd: sub.current_period_end, canceled: sub.cancel_at_period_end === 1, now: planId },
        `plan-lapse:${sub.plan_id}:${sub.current_period_end}`,
      );
    }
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

  private async paidSubscription(workspaceId: string): Promise<{ plan_id: string; price_cents: number } | null> {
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
    return { plan_id: plan.id, price_cents: plan.price_cents };
  }

  /**
   * A caller-requested plan switch (story 0.9, audit risk 14). It never takes a payment:
   * - a zero-price plan grants nothing paid and stays switchable;
   * - a priced plan needs a paid state, and may cost at most what the current paid plan costs (an upgrade needs a
   *   payment, so it is refused with 402; story 3.7: `POST /subscriptions/checkout` starts one, and only the verified
   *   webhook applies it);
   * - a switch between paid plans keeps the current period end and cancel flag: changing plan never renews, and
   *   (story 3.7) grants no credits, which a priced plan only gets with a verified payment.
   */
  async changePlan(
    workspaceId: string,
    planIdRaw: string,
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
    if (target.price_cents > paid.price_cents) {
      return {
        ok: false,
        status: 402,
        code: "PAYMENT_REQUIRED",
        error: `Upgrading to plan "${target.id}" costs more than the current plan and needs a payment. Start one with POST /subscriptions/checkout; the plan changes only when the payment provider confirms it. The plan was not changed.`,
      };
    }
    await scoped(this.db, workspaceId).update("sub_subscriptions", {
      plan_id: target.id,
      // Story 1.20: the new plan's credits for this period are not granted yet (the ledger key still stops a repeat).
      ...this.resetCreditsMarker(),
      updated_at: new Date().toISOString(),
    });
    return { ok: true, subscription: await this.getSubscription(workspaceId) };
  }

  /**
   * Assigns or upgrades a workspace to a plan.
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

    const update = () =>
      scoped(this.db, workspaceId).update("sub_subscriptions", {
        plan_id: plan.id,
        status: "active",
        current_period_end: periodEnd,
        cancel_at_period_end: 0,
        provider_subscription_id: null,
        grace_ends_at: null,
        past_due_since: null,
        // Story 1.20: the (possibly new) plan's credits for this period are not marked granted yet.
        ...this.resetCreditsMarker(),
        updated_at: now,
      });
    const existing = await scoped(this.db, workspaceId).first("sub_subscriptions");
    if (existing) {
      await update();
    } else {
      try {
        await scoped(this.db, workspaceId).insert("sub_subscriptions", {
          plan_id: plan.id,
          status: "active",
          current_period_end: periodEnd,
          cancel_at_period_end: 0,
          created_at: now,
          updated_at: now,
        });
      } catch (error) {
        // Two first reads of a workspace can both find no row; the one that loses the insert updates the row instead.
        if (!/UNIQUE|constraint/i.test(error instanceof Error ? error.message : String(error))) throw error;
        await update();
      }
    }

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
   * Cancels a workspace's subscription (at period end or immediately).
   */
  async cancelSubscription(workspaceId: string, immediately = false): Promise<boolean> {
    const now = new Date().toISOString();
    const result = immediately
      ? await scoped(this.db, workspaceId).update("sub_subscriptions", {
          status: "canceled",
          updated_at: now,
        })
      : await scoped(this.db, workspaceId).update("sub_subscriptions", {
          cancel_at_period_end: 1,
          updated_at: now,
        });

    return result.meta.changes > 0;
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
