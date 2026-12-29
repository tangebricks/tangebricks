import type { Context, MiddlewareHandler } from "hono";
import type { D1Like } from "@tangebricks/sdk";
import type { PlanEnv } from "./middleware.ts";
import { isUnpaid, planInForce } from "./plan-state.ts";
import type { ProviderLinkRow } from "./plan-state.ts";
import { PlanService } from "./plans.ts";
import { unappliedPayment } from "./subscription-webhook.ts";

/**
 * Story 14.11 (beta): plan gates that say why. A refusal is 402 with a reason, so an app can tell "upgrade" from "your
 * payment failed". Inside the grace period of a past-due plan everything stays allowed, and `state` says "past_due".
 */
export type EntitlementReason =
  | "feature_not_in_plan"
  | "limit_not_in_plan"
  | "limit_reached"
  /** The plan ended because a renewal was not paid. */
  | "payment_overdue"
  /** A payment was received and could not be applied; the app's owner has to settle it. */
  | "payment_not_applied"
  | "subscription_canceled"
  | "plan_unknown";

export type EntitlementCheck =
  | { allowed: true; plan: string; state: string; graceEndsAt?: string; limit?: number }
  | { allowed: false; reason: EntitlementReason; plan: string; limit?: number };

/** A feature the plan must include, or a numeric limit and how much of it is used (allowed while `used` is below it). */
export type EntitlementQuestion = { feature: string } | { limit: string; used: number };

export interface EntitlementOptions {
  /** The app's `defaultTier` setting. Default "free". */
  defaultTier?: string;
}

/** Decides one question for a workspace the caller has verified. Throws when the plan cannot be read: never "allowed". */
export async function checkEntitlement(
  db: D1Like,
  workspaceId: string,
  question: EntitlementQuestion,
  options: EntitlementOptions = {},
): Promise<EntitlementCheck> {
  if ("limit" in question && !(Number.isFinite(question.used) && question.used >= 0)) throw new RangeError("used must be a number from 0");
  const sub = await new PlanService(db, options.defaultTier).getSubscription(workspaceId);
  const plan = sub.plan_id;
  if (!sub.plan) return { allowed: false, reason: "plan_unknown", plan };
  if (planInForce(sub, sub.plan.price_cents)) {
    const value = Object.hasOwn(sub.plan.features, keyOf(question)) ? sub.plan.features[keyOf(question)] : undefined;
    const allowed = {
      allowed: true as const,
      plan,
      state: sub.status,
      ...(sub.status === "past_due" && sub.grace_ends_at ? { graceEndsAt: sub.grace_ends_at } : {}),
    };
    if ("feature" in question) {
      if (value === true || (typeof value === "number" && value > 0)) return allowed;
    } else if (typeof value === "number") {
      if (question.used < value) return { ...allowed, limit: value };
      return { allowed: false, reason: (sub.plan.price_cents > 0 ? null : await billingReason(db, workspaceId)) ?? "limit_reached", plan, limit: value };
    }
  } else if (sub.status === "canceled") {
    return { allowed: false, reason: (await billingReason(db, workspaceId)) ?? "subscription_canceled", plan };
  }
  const billing = sub.plan.price_cents > 0 ? null : await billingReason(db, workspaceId);
  return { allowed: false, reason: billing ?? ("feature" in question ? "feature_not_in_plan" : "limit_not_in_plan"), plan };
}

const keyOf = (question: EntitlementQuestion) => ("feature" in question ? question.feature : question.limit);

/** Whether the workspace is off its plan because of a payment, rather than by choice. */
async function billingReason(db: D1Like, workspaceId: string): Promise<"payment_not_applied" | "payment_overdue" | null> {
  if (await unappliedPayment(db, workspaceId)) return "payment_not_applied";
  // The linked plan that ended last says why there is none now.
  const last = await db
    .prepare(
      "SELECT * FROM sub_provider_links WHERE workspace_id = ? AND access_ends_at IS NOT NULL ORDER BY access_ends_at DESC, provider_subscription_id LIMIT 1",
    )
    .bind(workspaceId)
    .first<ProviderLinkRow>();
  return last && isUnpaid(last) ? "payment_overdue" : null;
}

const MESSAGES: Record<EntitlementReason, string> = {
  feature_not_in_plan: "The current plan does not include this feature",
  limit_not_in_plan: "The current plan does not include this",
  limit_reached: "The current plan's limit is reached",
  payment_overdue: "The plan ended because its renewal was not paid",
  payment_not_applied: "A payment was received but could not be applied to the plan; contact support",
  subscription_canceled: "The subscription is canceled",
  plan_unknown: "The current plan is not known",
};

function gate(ask: (c: Context<PlanEnv>) => EntitlementQuestion | Promise<EntitlementQuestion>, options: EntitlementOptions): MiddlewareHandler<PlanEnv> {
  return async (c, next) => {
    // The verified workspace only (story 3.2): never one the caller named.
    const workspaceId = c.get("ctx")?.workspaceId ?? c.get("workspace")?.id;
    if (!workspaceId) return c.json({ error: { code: "MISSING_WORKSPACE_CONTEXT", message: "Missing workspace context" } }, 400);
    let question: EntitlementQuestion;
    let check: EntitlementCheck;
    try {
      question = await ask(c);
      check = await checkEntitlement(c.env.DB, workspaceId, question, options);
    } catch (error) {
      console.error("subscription-plans: entitlement check failed:", error instanceof Error ? error.name : "error");
      return c.json({ error: { code: "ENTITLEMENT_UNAVAILABLE", message: "The plan could not be checked; try again" } }, 503);
    }
    if (!check.allowed) {
      const { reason, plan, limit } = check;
      const key = keyOf(question);
      return c.json(
        { error: { code: "ENTITLEMENT_REQUIRED", message: MESSAGES[reason] }, reason, required: key, plan, ...(limit === undefined ? {} : { limit }) },
        402,
      );
    }
    await next();
  };
}

/** Lets a request through only when the workspace's plan includes `feature`; otherwise 402 with a reason. Mount it after the workspace guard. */
export function requireEntitlement(feature: string, options: EntitlementOptions = {}): MiddlewareHandler<PlanEnv> {
  return gate(() => ({ feature }), options);
}

/**
 * Lets a request through only while `used` (counted by the app, for the verified workspace) is below the plan's `limit`.
 * It is a check before the work, not a reservation: two requests at the same moment can both pass the last unit.
 */
export function requireLimit(
  limit: string,
  used: (c: Context<PlanEnv>) => number | Promise<number>,
  options: EntitlementOptions = {},
): MiddlewareHandler<PlanEnv> {
  return gate(async (c) => ({ limit, used: await used(c) }), options);
}
