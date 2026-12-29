// Story 14.11: what the past-due tests share: the tables, a linked workspace, and Stripe-shaped webhooks signed locally.
// No provider is called and no key is real.
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { createStripeGatewayCore } from "../../../../packages/gateway-adapters/src/stripe-core.ts";
import { hmacSha256, toHex } from "../../../../packages/gateway-adapters/src/webhook-signature.ts";
import auth0001 from "../../../core-auth/migrations/0001_core_auth.sql?raw";
import mw0001 from "../../../multi-workspace/migrations/0001_multi_workspace.sql?raw";
import m0001 from "../../migrations/0001_subscription_plans.sql?raw";
import m0002 from "../../migrations/0002_plan_credits.sql?raw";
import m0003 from "../../migrations/0003_plan_orders.sql?raw";
import m0004 from "../../migrations/0004_past_due.sql?raw";
import { PlanService, createPlanRoutes, linkProviderSubscription } from "../../src/index.ts";
import type { PlanEnv, PlanRouteOptions } from "../../src/index.ts";

export const db = env.DB as unknown as D1Like;
export const DAY = 86_400_000;
export const SECRET = "whsec_local_fixture";
/** Whole seconds, as the provider sends times. */
export const BASE = Math.floor(Date.now() / 1000) * 1000;
export const at = (days: number) => new Date(BASE + days * DAY).toISOString();
const seconds = (days: number) => Math.floor((BASE + days * DAY) / 1000);

export async function reset(): Promise<void> {
  const tables = [
    "sub_dunning_emails",
    "sub_pending_provider_events",
    "sub_provider_events",
    "sub_provider_links",
    "sub_plan_orders",
    "sub_subscriptions",
    "sub_plans",
  ];
  const others = ["mw_invites", "mw_members", "mw_workspaces", "session", "account", "verification", "user"];
  for (const t of [...tables, ...others]) await db.prepare(`DROP TABLE IF EXISTS "${t}"`).run();
  for (const sql of [auth0001, mw0001, m0001, m0002, m0003, m0004]) await applyMigration(db, sql);
  const plans = new PlanService(db);
  await plans.createPlan("free", "Free", 0, "month", { max_projects: 1 });
  await plans.createPlan("basic", "Basic", 900, "month");
  await plans.createPlan("pro", "Pro", 4900, "month", { deep_ai: true, max_projects: 10 });
}

export const TERMS = { planId: "pro", amountMinor: 4900, currency: "INR" };
export const link = (ws = "ws_a", id = "a", options?: Parameters<typeof linkProviderSubscription>[3]) =>
  linkProviderSubscription(db, ws, { ...TERMS, subscriptionId: `sub_${id}`, customerId: `cus_${id}` }, options);

const gateway = createStripeGatewayCore({
  call: () => Promise.reject(new Error("no provider call expected")),
  webhookSecret: SECRET,
  providerError: (message) => new Error(message),
});

/** The brick's routes; `x-ws` and `x-role` stand in for the workspace middleware. */
export function appWith(options: Partial<PlanRouteOptions> = {}): Hono<PlanEnv> {
  const app = new Hono<PlanEnv>();
  app.use("*", async (c, next) => {
    const workspaceId = c.req.header("x-ws");
    if (workspaceId) c.set("ctx", { workspaceId, userId: "u_owner", role: c.req.header("x-role") ?? "owner" });
    if (c.req.header("x-user")) c.set("user", { uid: c.req.header("x-user")! });
    await next();
  });
  app.route("/api", createPlanRoutes({ gateway, currency: "INR", ...options }));
  return app;
}

let n = 0;
export interface Sent {
  id?: string;
  sub?: string;
  secret?: string;
  signedAt?: number;
  /** Days from now the event happened at the provider. */
  happened?: number;
  invoice?: Record<string, unknown>;
}

/** Delivers one signed Stripe event to POST /plans/webhook. */
export async function deliver(
  app: Hono<PlanEnv>,
  type: string,
  from: number,
  to: number,
  more: Sent = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const id = more.sub ?? "a";
  const object =
    type === "customer.subscription.deleted"
      ? { id: `sub_${id}`, customer: `cus_${id}` }
      : {
          customer: `cus_${id}`,
          parent: { subscription_details: { subscription: `sub_${id}` } },
          billing_reason: "subscription_cycle",
          status: type === "invoice.paid" ? "paid" : "open",
          amount_paid: type === "invoice.paid" ? 4900 : 0,
          currency: "inr",
          lines: { data: [{ type: "subscription", proration: false, period: { start: seconds(from), end: seconds(to) } }] },
          ...more.invoice,
        };
  const raw = JSON.stringify({ id: more.id ?? `evt_${++n}`, type, created: seconds(more.happened ?? 0), data: { object } });
  const t = Math.floor((more.signedAt ?? Date.now()) / 1000);
  const signature = toHex(await hmacSha256(more.secret ?? SECRET, `${t}.${raw}`));
  const res = await app.request("/api/plans/webhook", { method: "POST", body: raw, headers: { "stripe-signature": `t=${t},v1=${signature}` } }, env);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
export const paid = (app: Hono<PlanEnv>, from: number, to: number, more?: Sent) => deliver(app, "invoice.paid", from, to, more);
export const failed = (app: Hono<PlanEnv>, from: number, to: number, more?: Sent) => deliver(app, "invoice.payment_failed", from, to, more);

export const count = async (table: string, where = "1 = 1") =>
  (await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).first<{ n: number }>())!.n;
export const planOf = async (ws = "ws_a") => {
  const sub = await new PlanService(db).getSubscription(ws);
  return `${sub.plan_id}/${sub.status}`;
};
