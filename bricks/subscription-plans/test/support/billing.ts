// Story 14.11: what the past-due tests share: the tables, a linked workspace, and a stand-in gateway whose webhooks are
// signed locally (HMAC over the time and the body, five minutes). Stripe's own payloads and signature are tested in
// packages/gateway-adapters, and through an assembled app in packages/assembler/test/past-due.attack.test.ts.
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like, PaymentGateway, SubscriptionEvent } from "@tangebricks/sdk";
import auth0001 from "../../../core-auth/migrations/0001_core_auth.sql?raw";
import mw0001 from "../../../multi-workspace/migrations/0001_multi_workspace.sql?raw";
import m0001 from "../../migrations/0001_subscription_plans.sql?raw";
import m0002 from "../../migrations/0002_plan_credits.sql?raw";
import m0003 from "../../migrations/0003_plan_orders.sql?raw";
import m0004 from "../../migrations/0004_past_due.sql?raw";
import m0005 from "../../migrations/0005_provider_subscription_starts.sql?raw";
import m0006 from "../../migrations/0006_provider_subscription_ends.sql?raw";
import m0007 from "../../migrations/0007_plan_order_offer.sql?raw";
import { PlanService, createPlanRoutes, linkProviderSubscription, runDunningSweep } from "../../src/index.ts";
import type { ApplyOptions, DunningOptions, PlanEnv, PlanRouteOptions } from "../../src/index.ts";

export const db = env.DB as unknown as D1Like;
const DAY = 86_400_000;
const SECRET = "whsec_local_fixture";
/** Whole seconds, as the provider sends times. */
const BASE = Math.floor(Date.now() / 1000) * 1000;
export const at = (days: number) => new Date(BASE + days * DAY).toISOString();

export async function reset(): Promise<void> {
  const tables = [
    "sub_subscription_starts",
    "sub_provider_customers",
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
  for (const sql of [auth0001, mw0001, m0001, m0002, m0003, m0004, m0005, m0006, m0007]) await applyMigration(db, sql);
  const plans = new PlanService(db);
  await plans.createPlan("free", "Free", 0, "month", { max_projects: 1 });
  await plans.createPlan("basic", "Basic", 900, "month");
  await plans.createPlan("pro", "Pro", 4900, "month", { deep_ai: true, max_projects: 10 });
}

export const TERMS = { planId: "pro", amountMinor: 4900, currency: "INR" };
export const link = (ws = "ws_a", id = "a", options: ApplyOptions = { graceDays: 3, credits: {} }) =>
  linkProviderSubscription(db, ws, { ...TERMS, subscriptionId: `sub_${id}`, customerId: `cus_${id}` }, options);

async function sign(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function signatureHolds(rawBody: string, headers: Headers): Promise<boolean> {
  const time = Number(headers.get("x-time"));
  return Math.abs(Date.now() - time) <= 5 * 60_000 && headers.get("x-signature") === (await sign(SECRET, `${time}.${rawBody}`));
}

const noCall = () => Promise.reject(new Error("no provider call expected"));
const gateway: PaymentGateway = {
  createOrder: noCall,
  fetchOrder: noCall,
  verifyWebhook: async (rawBody, headers) => ({ kind: (await signatureHolds(rawBody, headers)) ? "ignored" : "invalid" }),
  verifySubscriptionWebhook: async (rawBody, headers) =>
    (await signatureHolds(rawBody, headers)) ? { kind: "subscription", event: JSON.parse(rawBody) as SubscriptionEvent } : { kind: "invalid" },
};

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
  /** What differs in the event itself. */
  event?: Partial<SubscriptionEvent>;
}

/** Delivers one signed event to POST /plans/webhook. `from` and `to` are the period, in days from now. */
export async function deliver(
  app: Hono<PlanEnv>,
  type: SubscriptionEvent["type"],
  from: number,
  to: number,
  more: Sent = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const id = more.sub ?? "a";
  const event: SubscriptionEvent = {
    eventId: more.id ?? `evt_${++n}`,
    type,
    occurredAt: at(more.happened ?? 0),
    subscriptionId: `sub_${id}`,
    customerId: `cus_${id}`,
    ...(type === "canceled" ? {} : { period: { start: at(from), end: at(to) } }),
    ...(type === "paid" ? { amountMinor: 4900, currency: "INR" } : {}),
    ...more.event,
  };
  const raw = JSON.stringify(event);
  const time = more.signedAt ?? Date.now();
  const headers = { "x-time": String(time), "x-signature": await sign(more.secret ?? SECRET, `${time}.${raw}`) };
  const res = await app.request("/api/plans/webhook", { method: "POST", body: raw, headers }, env);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
export const paid = (app: Hono<PlanEnv>, from: number, to: number, more?: Sent) => deliver(app, "paid", from, to, more);
export const failed = (app: Hono<PlanEnv>, from: number, to: number, more?: Sent) => deliver(app, "payment_failed", from, to, more);

export const count = async (table: string, where = "1 = 1") =>
  (await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).first<{ n: number }>())!.n;
export const planOf = async (ws = "ws_a") => {
  const sub = await new PlanService(db).getSubscription(ws);
  return `${sub.plan_id}/${sub.status}`;
};

/** The schedule at `days` from now, with `mailer` as the sender. */
export const sweepAt = (days: number, options: DunningOptions, dbUsed: D1Like = db) =>
  runDunningSweep({ controller: { scheduledTime: Date.parse(at(days)) + 60_000 }, env: { DB: dbUsed }, options });
