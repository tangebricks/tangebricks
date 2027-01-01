import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import {
  NotConfiguredError,
  isPaymentCurrency,
  isProviderRefusal,
  providerUnknown,
  paymentNotifyUrl,
  platformOperatorRefusal,
  readBoundedText,
  requirePermission,
} from "@tangebricks/sdk";
import type { PaymentGateway, WebhookVerification } from "@tangebricks/sdk";
import { CancelTargetError, PlanService, SubscriptionManagedError } from "./plans.ts";
import { createPlanEntitlementMiddleware } from "./middleware.ts";
import type { PlanEnv } from "./middleware.ts";
import { paidPlanCredits } from "./credits.ts";
import type { CreditPeriod, PlanAuditRecorder, PlanCreditCharger, PlanCreditsConfig } from "./credits.ts";
import { planCreditSource } from "./credit-source.ts";
import { parsePlanCatalog, planCatalogEnsurer } from "./catalog.ts";
import { WEBHOOK_SECRET_NAME } from "./payment-request.ts";
import type { PaymentGatewayResolver } from "./payment-request.ts";
import { PLAN_ORDER_ID, besideCheckout, checkoutRefusal, confirmPlanOrder, createPlanOrder, hasPendingCheckout, replacedPlan } from "./payments.ts";
import type { CheckoutRefusal } from "./payments.ts";
import { PLAN_PERMISSIONS } from "./permissions.ts";
import { graceDaysOf } from "./past-due.ts";
import { askProvider } from "./subscription-check.ts";
import { cancelAtProvider, portalCustomer, resumeAtProvider } from "./subscription-manage.ts";
import { closeOpenStart, settleStart, startSubscription } from "./subscription-start.ts";
import { listUnappliedPayments, paidNotInForce, receiveSubscriptionEvent, unappliedPayment } from "./subscription-webhook.ts";

export interface PlanRouteOptions {
  defaultTier?: "free" | "pro" | "enterprise";
  /**
   * Story 1.20: the `planCredits` setting ("free:100,pro:1000"). The assembler passes it, with `creditPeriod` and
   * credit-wallet's `walletCharger` as `charger`, only while it is set; then reading or creating a workspace's
   * subscription grants that plan's credits once per period.
   */
  planCredits?: string;
  creditPeriod?: CreditPeriod;
  charger?: PlanCreditCharger;
  /**
   * Story 3.7: plans declared by configuration (`"free:0:month,pro:100:month"`: id, price in the payment currency's minor
   * unit, interval). They exist with exactly that price and interval; `POST /plans` cannot change them.
   */
  planCatalog?: string;
  /** Story 3.7: audit-trail's auditRecorder (optional); each paid upgrade and each credit grant is audited once. */
  auditRecorder?: PlanAuditRecorder;
  /**
   * Story 3.7: a host's own payment gateway. Optional: without it (or a configured provider) `POST
   * /subscriptions/checkout` and `POST /plans/webhook` answer 503 NOT_CONFIGURED, and a priced plan cannot be bought.
   * Either way a plan is upgraded only by the verified webhook, never by a client call.
   */
  gateway?: PaymentGateway;
  /**
   * Story 3.7: builds a real provider's gateway per request from configuration (the assembler passes
   * `resolvePaymentGateway` from `@tangebricks/gateway-adapters/configured` when `paymentProvider` is set). Its keys come from
   * the Worker's secrets in `env`, never from options.
   */
  gatewayResolver?: PaymentGatewayResolver;
  /** Story 3.7: the provider the resolver builds ("cashfree" or "stripe"); empty means none. */
  paymentProvider?: string;
  /** Story 3.7: "sandbox" (test mode) or "production" (live keys). Production is never assumed. */
  paymentEnvironment?: string;
  /** Story 3.7: the ISO 4217 currency plan prices are charged in (the `paymentCurrency` setting). Required for payments. */
  currency?: string;
  /**
   * Story 14.11 (beta): the `pastDueGraceDays` setting, 0 to 60, default 3: how long a plan a provider subscription pays
   * for goes on after its paid period, waiting for the renewal. No other plan has a grace period.
   */
  pastDueGraceDays?: number;
  /**
   * Story 14.12 (beta, test mode): the `recurringSubscriptions` setting, off by default. On, `POST /subscriptions/start` starts a
   * recurring subscription at the provider. It needs Stripe (or a host's gateway with `subscriptions`) and
   * `paymentEnvironment` "sandbox"; a live key is refused.
   */
  recurringSubscriptions?: boolean;
  /** Story 3.7: the app's public origin the provider is told to notify. Empty: the request's host, always over https. */
  publicOrigin?: string;
}

export const ChangePlanSchema = z.object({
  planId: z.string().min(1).max(64),
});

export const CheckoutSchema = z.object({
  planId: z.string().min(1).max(64),
  // Some providers (Cashfree) refuse an order without the customer's phone; passed on, never stored.
  customerPhone: z
    .string()
    .regex(/^\+?[0-9]{8,15}$/)
    .optional(),
});

const ReturnPath = z
  .string()
  .max(500)
  .regex(/^\/(?![/\\])[^\\\s]*$/)
  .default("/");

export const StartSubscriptionSchema = z.object({
  planId: z.string().min(1).max(64),
  // Where the provider's page sends the customer afterwards: a path of this app, never another site.
  returnPath: ReturnPath,
});

export const PortalSchema = z.object({ returnPath: ReturnPath });
/** One of the workspace's own linked subscriptions, when another than the one in force is meant. */
const SubscriptionId = z.string().min(1).max(128).optional();
export const ResumeSchema = z.object({ subscriptionId: SubscriptionId });

export const CancelPlanSchema = z.object({
  immediately: z.boolean().default(false),
  subscriptionId: SubscriptionId,
  // The plan paid once that is meant, when a subscription is paid for beside it.
  paidOncePlanId: z.string().min(1).max(64).optional(),
});

export const CreatePlanSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(64),
  priceCents: z.number().int().min(0),
  billingInterval: z.enum(["month", "year", "one_time"]),
  features: z.record(z.string(), z.union([z.boolean(), z.number(), z.string()])).default({}),
});

type Ctx = Context<PlanEnv>;

/** Every error answer has the shared shape `{ error: { code, message } }`; `extra` fields sit alongside it. */
const fail = (c: Ctx, status: ContentfulStatusCode, code: string, message: string, extra: Record<string, unknown> = {}) =>
  c.json({ error: { code, message }, ...extra }, status);
const refused = (c: Ctx, denied: { status: 401 | 403; body: { error: string } }) =>
  fail(c, denied.status, denied.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN", denied.body.error);
const noWorkspace = (c: Ctx) => fail(c, 400, "MISSING_WORKSPACE_CONTEXT", "Missing workspace context");

export function createPlanRoutes(options: PlanRouteOptions = {}): Hono<PlanEnv> {
  const app = new Hono<PlanEnv>();
  const credits: PlanCreditsConfig = {
    ...(options.charger ? { charger: options.charger } : {}),
    ...(options.planCredits ? { planCredits: options.planCredits } : {}),
    ...(options.creditPeriod ? { creditPeriod: options.creditPeriod } : {}),
    ...(options.auditRecorder ? { auditRecorder: options.auditRecorder } : {}),
  };
  const planService = (db: PlanEnv["Bindings"]["DB"]) => new PlanService(db, options.defaultTier, credits, undefined, options.recurringSubscriptions === true);
  const graceDays = graceDaysOf(options.pastDueGraceDays);
  // Checked once, here: a malformed catalog fails when the routes are built.
  const catalog = parsePlanCatalog(options.planCatalog);
  const configuredPlanIds = new Set(catalog.map((plan) => plan.id));
  // Story 3.7: a workspace is never put on a priced plan without a payment, so the default tier cannot be a priced plan.
  const defaultTier = (options.defaultTier ?? "free").toLowerCase();
  const pricedDefault = catalog.find((plan) => plan.id === defaultTier && plan.priceCents > 0);
  if (pricedDefault)
    throw new RangeError(`defaultTier "${defaultTier}" is priced ${pricedDefault.priceCents} in planCatalog; the default tier must be a free plan (price 0)`);
  const ensurePlanCatalog = planCatalogEnsurer(catalog);
  // A new workspace has its credits on its first use, whatever that is: the wallet asks here before it refuses a charge.
  if (credits.planCredits) credits.charger?.useCreditSource?.(planCreditSource(planService, credits, defaultTier, ensurePlanCatalog));

  // Story 3.7: payments need a gateway (a host's own, or one built from configuration) and a currency; either missing
  // is NOT_CONFIGURED, never a guessed default.
  const configuredProvider = typeof options.paymentProvider === "string" && options.paymentProvider.trim().length > 0;
  const paymentsConfigured = (Boolean(options.gateway) || (Boolean(options.gatewayResolver) && configuredProvider)) && isPaymentCurrency(options.currency);
  /** Throws NotConfiguredError when the configured provider is missing a secret or a setting. */
  const gatewayFor = (c: Ctx, forOrder?: { customerPhone: string | undefined }): PaymentGateway | undefined => {
    if (options.gateway) return options.gateway;
    if (!options.gatewayResolver || !configuredProvider) return undefined;
    const webhookPath = new URL(c.req.url).pathname.replace(
      /\/(?:subscriptions\/(?:checkout|start\/close|start|change|cancel|resume|portal)|plans\/webhook)$/,
      "/plans/webhook",
    );
    const notifyUrl = paymentNotifyUrl(c.req.url, webhookPath, options.publicOrigin);
    // Only a new order sends the notify URL; without a usable one no order is created.
    if (forOrder && notifyUrl === null) throw Object.assign(new Error("no public https origin to notify"), { code: "NOTIFY_URL_UNAVAILABLE" });
    return options.gatewayResolver({
      provider: options.paymentProvider,
      environment: options.paymentEnvironment,
      env: c.env,
      // Verifying a webhook or fetching an order never sends it, so a placeholder stands in when the host is unusable.
      notifyUrl: notifyUrl ?? `https://notify-url.invalid${webhookPath}`,
      webhookSecretName: WEBHOOK_SECRET_NAME,
      ...(forOrder?.customerPhone !== undefined ? { customerPhone: forOrder.customerPhone } : {}),
    });
  };
  const notConfigured = (c: Ctx) =>
    fail(c, 503, "NOT_CONFIGURED", "NOT_CONFIGURED: no payment gateway or payment currency is configured for plans; nothing was created or changed.");

  // Story 14.12. Before a cancel or a switch to a free plan is a success: the answer when a subscription is being started, or one
  // may have been paid and nobody knows; null when neither is so. One query for a workspace that starts nothing.
  const unsettledStart = async (c: Ctx, workspaceId: string): Promise<Response | null> => {
    try {
      const settled = await settleStart(c.env.DB, () => gatewayFor(c)?.subscriptions, workspaceId, { graceDays, credits });
      if (settled !== "unsure") return settled === "running" ? startPending(c) : null;
    } catch (error) {
      if (error instanceof NotConfiguredError && error.code === "NOT_CONFIGURED") return notConfigured(c);
    }
    console.error(JSON.stringify({ brick: "subscription-plans", event: "subscription_start_not_settled", workspaceId }));
    return fail(
      c,
      502,
      "GATEWAY_ERROR",
      "A recurring subscription was started for this workspace, and the payment provider could not be asked whether it was paid. Nothing was changed; try again.",
    );
  };
  /** Before a refusal because a subscription has not ended: asks the provider, whose event may have been missed. */
  const askAgain = async (c: Ctx, workspaceId: string): Promise<{ ended: string[]; live: string[] } | null> => {
    try {
      const gateway = gatewayFor(c)?.subscriptions;
      const answer = gateway ? await askProvider(c.env.DB, gateway, workspaceId, { graceDays, credits }) : null;
      return answer && answer.ended.length > 0 ? answer : null;
    } catch (error) {
      if (!(error instanceof NotConfiguredError))
        console.error(JSON.stringify({ brick: "subscription-plans", event: "subscription_not_checked", workspaceId }));
      return null;
    }
  };

  /** Ends subscriptions at the provider. Null once the provider has confirmed each; else the answer, which is never a success. */
  const endThere = async (c: Ctx, workspaceId: string, managed: SubscriptionManagedError, immediately: boolean): Promise<Response | null> => {
    let gateway: PaymentGateway["subscriptions"];
    try {
      gateway = gatewayFor(c)?.subscriptions;
    } catch (error) {
      if (!(error instanceof NotConfiguredError)) throw error;
    }
    if (!gateway) return cancelElsewhere(c);
    const { subscriptions } = managed;
    const result = await cancelAtProvider(c.env.DB, gateway, planService(c.env.DB), workspaceId, { subscriptions, immediately }, { graceDays, credits });
    if (result === "unknown") return cancelElsewhere(c, subscriptions);
    return result === "done" ? null : notConfirmed(c, subscriptions);
  };
  /** The gateway for a route that exists only with the setting on, or the answer when there is none. */
  const recurringGateway = (c: Ctx): { gateway: NonNullable<PaymentGateway["subscriptions"]> } | { answer: Response } => {
    if (!options.recurringSubscriptions) return { answer: fail(c, 404, "NOT_FOUND", "Not found") };
    try {
      const gateway = paymentsConfigured && options.paymentEnvironment === "sandbox" ? gatewayFor(c)?.subscriptions : undefined;
      if (gateway) return { gateway };
    } catch (error) {
      if (!(error instanceof NotConfiguredError)) throw error;
    }
    return { answer: recurringUnavailable(c) };
  };
  /** Where the provider's page sends the customer: only the app's own origin. */
  const returnUrlOf = (c: Ctx, returnPath: string): { url: string } | { answer: Response } => {
    const home = paymentNotifyUrl(c.req.url, "/", options.publicOrigin);
    if (!home)
      return { answer: fail(c, 503, "NOTIFY_URL_UNAVAILABLE", "The app has no public https address for the payment provider to use: set publicOrigin") };
    const url = new URL(returnPath, home);
    return url.origin === new URL(home).origin ? { url: url.toString() } : { answer: fail(c, 400, "VALIDATION_ERROR", "Invalid returnPath") };
  };

  // Story 3.7: the declared plans exist with their configured price before anything reads a plan. A failed write is
  // logged and tried again on the next request; it never fails the request (a missing plan is then 404 at checkout).
  app.use("*", async (c, next) => {
    try {
      await ensurePlanCatalog(c.env.DB);
    } catch (error) {
      console.error(JSON.stringify({ brick: "subscription-plans", event: "plan_catalog_error", message: error instanceof Error ? error.name : "error" }));
    }
    await next();
  });
  app.use("*", createPlanEntitlementMiddleware(options.defaultTier, credits));

  // List public plans
  app.get("/plans", async (c) => {
    const service = planService(c.env.DB);
    const plans = await service.listPlans();
    return c.json({ plans }, 200);
  });

  // Story 14.11 (beta): subscription payments the provider took and this brick did not apply, across every workspace, so
  // the app's owner can settle them. Platform operators only.
  app.get("/plans/unapplied-payments", async (c) => {
    const denied = await platformOperatorRefusal(c.env, c.get("user"), c.get("ctx"));
    if (denied) return refused(c, denied);
    return c.json(await listUnappliedPayments(c.env.DB), 200);
  });

  // Create or update a plan definition. Plans and their prices are global (every tenant buys from them), so only a
  // platform operator may write them; no workspace role is enough (audit risk 14).
  app.post("/plans", async (c) => {
    const denied = await platformOperatorRefusal(c.env, c.get("user"), c.get("ctx"));
    if (denied) return refused(c, denied);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return fail(c, 400, "INVALID_JSON", "Invalid JSON body");
    }

    const parsed = CreatePlanSchema.safeParse(body);
    if (!parsed.success) {
      return fail(c, 400, "VALIDATION_ERROR", parsed.error.issues.map((i) => i.message).join(", "));
    }

    // Story 3.7: a plan declared by the planCatalog setting is owned by configuration; an operator cannot reprice it.
    if (configuredPlanIds.has(parsed.data.id.trim().toLowerCase())) {
      return fail(c, 409, "PLAN_CONFIGURED", `Plan "${parsed.data.id.trim().toLowerCase()}" is declared by the planCatalog setting; change it there.`);
    }

    const service = planService(c.env.DB);
    const plan = await service.createPlan(parsed.data.id, parsed.data.name, parsed.data.priceCents, parsed.data.billingInterval, parsed.data.features);

    return c.json({ plan }, 201);
  });

  // Story 3.7: the payment provider's notification for a plan order. The provider calls it, so it has no user and no
  // workspace and is outside the workspace guard (the manifest guards /subscriptions only); the signature over the raw
  // body is its authentication. A verified webhook only names an order: the order is re-fetched from the provider and
  // must match the stored one (id, amount, currency, customer). Only then is the plan switched
  // and its credits granted, once, as they were stored with the order (story 14.38). Answers: 200 applied, already
  // processed, a mismatch or not ours; 401 bad signature; 409 not paid yet; 502 the provider could not be asked (both retried).
  app.post("/plans/webhook", async (c) => {
    if (!paymentsConfigured) return notConfigured(c);
    // Bounded before any HMAC: a declared or actual body over 64 KiB is refused.
    const rawBody = await readBoundedText(c.req.raw);
    if (rawBody === null) {
      console.error(JSON.stringify({ brick: "subscription-plans", event: "webhook_too_large" }));
      return fail(c, 413, "BODY_TOO_LARGE", "Webhook body too large");
    }
    let verified: WebhookVerification;
    let gateway: PaymentGateway | undefined;
    try {
      gateway = gatewayFor(c);
      if (!gateway) return notConfigured(c);
      verified = await gateway.verifyWebhook(rawBody, c.req.raw.headers);
    } catch (error) {
      if (error instanceof NotConfiguredError) return notConfigured(c);
      console.error("POST /plans/webhook: signature check failed:", error instanceof Error ? error.name : "error");
      return fail(c, 500, "WEBHOOK_VERIFICATION_FAILED", "Webhook verification failed");
    }
    if (verified.kind === "invalid") {
      // Every refused webhook leaves a log row, holding no header, body or secret.
      console.warn("subscription-plans: payment webhook refused: missing, forged or stale signature");
      return fail(c, 401, "INVALID_SIGNATURE", "Invalid webhook signature");
    }
    if (verified.kind === "ignored" && gateway.verifySubscriptionWebhook) {
      const answer = await receiveSubscriptionEvent(
        c.env.DB,
        gateway,
        rawBody,
        c.req.raw.headers,
        { graceDays, credits },
        options.recurringSubscriptions === true,
      );
      return answer.status === 200 ? c.json(answer.body, 200) : fail(c, answer.status, answer.code, answer.message);
    }
    // Correctly signed but not about an order, or another brick's order on the same provider account: acknowledged.
    if (verified.kind === "ignored" || !PLAN_ORDER_ID.test(verified.orderId)) return c.json({ received: true, status: "ignored" }, 200);
    try {
      const result = await confirmPlanOrder(c.env.DB, gateway, verified.orderId, { credits });
      switch (result.status) {
        case "applied":
          return c.json({ received: true, status: "applied", planId: result.planId, refill: result.refill }, 200);
        case "already_processed":
          return c.json({ received: true, status: "already_processed" }, 200);
        case "order_not_found":
          // A signed event for an order this brick never recorded: acknowledged so the provider stops retrying, but
          // loudly, so it can be reconciled.
          console.error(
            `subscription-plans: signed payment webhook for an unknown order (order ${verified.orderId}, provider ref ${verified.providerRef ?? "none"})`,
          );
          return c.json({ received: true, status: "ignored" }, 200);
        case "not_paid":
          // The provider does not show the order paid yet (its webhook can arrive first): not 2xx, so it retries.
          return fail(c, 409, "PAYMENT_NOT_CONFIRMED", "The provider does not show this order paid yet; nothing was changed", {
            status: result.providerStatus,
          });
        case "gateway_error":
          return fail(c, 502, "GATEWAY_ERROR", "Could not verify with payment gateway");
        case "verification_mismatch":
          // Names the field only, never a value from the provider.
          // Terminal: the order is marked mismatch and audited, so the provider is told to stop (200), never to loop.
          console.warn(`subscription-plans: payment verification mismatch on ${result.field} for order ${verified.orderId}`);
          return c.json({ received: true, status: "verification_mismatch" }, 200);
        default: {
          const _exhaustive: never = result;
          return fail(c, 500, "WEBHOOK_FAILED", "Payment verification failed");
        }
      }
    } catch (error) {
      console.error("POST /plans/webhook:", error instanceof Error ? error.name : "error");
      return fail(c, 500, "WEBHOOK_FAILED", "Payment verification failed");
    }
  });

  // Get active subscription for caller's workspace
  app.get("/subscriptions/current", async (c) => {
    // The verified workspace only (story 3.2): never a workspace the caller named.
    const workspace = verifiedWorkspace(c);
    if (!workspace) return noWorkspace(c);

    const service = planService(c.env.DB);
    const sub = await service.getSubscription(workspace.id);
    // Story 14.11: a payment that was received and not applied is said here, never left for the customer to find out.
    const unapplied = await unappliedPayment(c.env.DB, workspace.id);
    // And a plan that is paid for while another one is in force.
    const beside = await paidNotInForce(c.env.DB, workspace.id);
    return c.json(
      { subscription: sub, ...(unapplied ? { unapplied_payment: unapplied } : {}), ...(beside.length > 0 ? { paid_not_in_force: beside } : {}) },
      200,
    );
  });

  // Upgrade or switch plan. Owner/admin by default (audit risk 14; story 3.4: `subscriptions.change`); a priced plan
  // needs a paid state (story 0.9).
  app.post("/subscriptions/change", async (c) => {
    const denied = await requirePermission(c, PLAN_PERMISSIONS, "subscriptions.change");
    if (denied) return denied;
    // The verified workspace only (story 3.2): never a workspace the caller named.
    const workspace = verifiedWorkspace(c);
    if (!workspace) return noWorkspace(c);

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return fail(c, 400, "INVALID_JSON", "Invalid JSON body");
    }

    const parsed = ChangePlanSchema.safeParse(body);
    if (!parsed.success) {
      return fail(c, 400, "VALIDATION_ERROR", "Invalid planId");
    }

    const service = planService(c.env.DB);
    // A page that may be paid at this moment: "you are on the free plan now" would not be true for long.
    if (((await service.getPlan(parsed.data.planId.trim()))?.price_cents ?? 0) <= 0) {
      const unsettled = await unsettledStart(c, workspace.id);
      if (unsettled) return unsettled;
    }
    let changed = await service.changePlan(workspace.id, parsed.data.planId).catch(managedAtProvider);
    if (changed instanceof SubscriptionManagedError) {
      // A switch to a free plan gives up the paid ones at once, as it always did, so they are ended at the provider first.
      const refusal = await endThere(c, workspace.id, changed, true);
      if (refusal) return refusal;
      changed = await service.changePlan(workspace.id, parsed.data.planId).catch(managedAtProvider);
      if (changed instanceof SubscriptionManagedError) return notConfirmed(c, changed.subscriptions);
    }
    if (!changed.ok) {
      // `code` stays at the top level too, for callers written before the shared error shape (story 3.2).
      return fail(c, changed.status, changed.code, changed.error, { code: changed.code });
    }
    return c.json({ subscription: changed.subscription }, 200);
  });

  // Story 3.7: start paying for a priced plan. Owner/admin by default (`subscriptions.change`). Records a pending plan
  // order for the plan's price and creates the provider order; the subscription does not change here. Only the verified
  // webhook (`POST /plans/webhook`) applies it.
  app.post("/subscriptions/checkout", async (c) => {
    const denied = await requirePermission(c, PLAN_PERMISSIONS, "subscriptions.change");
    if (denied) return denied;
    // The verified workspace and caller only: never a workspace or user the body names.
    const ctx = c.get("ctx");
    if (!ctx) return noWorkspace(c);
    if (!paymentsConfigured) return notConfigured(c);

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return fail(c, 400, "INVALID_JSON", "Invalid JSON body");
    }
    const parsed = CheckoutSchema.safeParse(body);
    if (!parsed.success) return fail(c, 400, "VALIDATION_ERROR", "Invalid planId or customerPhone");

    const service = planService(c.env.DB);
    const plan = await service.getPlan(parsed.data.planId.trim());
    if (!plan) return fail(c, 404, "PLAN_NOT_FOUND", `There is no plan "${parsed.data.planId.trim().toLowerCase()}".`);
    if (plan.price_cents <= 0) {
      return fail(c, 400, "PLAN_NOT_PRICED", `Plan "${plan.id}" has no price; switch to it with POST /subscriptions/change.`);
    }
    try {
      const settled = await settleStart(c.env.DB, () => gatewayFor(c)?.subscriptions, ctx.workspaceId, { graceDays, credits });
      if (settled === "running") return startPending(c);
      // Sold all the same after a day without an answer, or an outage would stop every sale for good. The owner's list has it.
      if (settled === "unsure")
        console.error(JSON.stringify({ brick: "subscription-plans", event: "checkout_beside_unconfirmed_start", workspaceId: ctx.workspaceId }));
    } catch (error) {
      if (error instanceof NotConfiguredError && error.code === "NOT_CONFIGURED") return notConfigured(c);
      console.error(JSON.stringify({ brick: "subscription-plans", event: "subscription_start_not_settled" }));
      return fail(c, 502, "GATEWAY_ERROR", "Payment gateway error");
    }
    const refusal = () => checkoutRefusal(c.env.DB, ctx.workspaceId, plan, options.recurringSubscriptions === true);
    let refusedAs = await refusal();
    if (refusedAs && (await askAgain(c, ctx.workspaceId))) refusedAs = await refusal();
    if (refusedAs) return besideSubscription(c, refusedAs, options.recurringSubscriptions === true);
    // A renewal of the plan the workspace holds is allowed (it extends the period); a second checkout while one for the
    // same plan is pending and recent is not.
    if (await hasPendingCheckout(c.env.DB, ctx.workspaceId, plan.id)) {
      return fail(c, 409, "CHECKOUT_PENDING", `A checkout for plan "${plan.id}" is already waiting for its payment; try again in a few minutes.`);
    }

    let gateway: PaymentGateway | undefined;
    try {
      gateway = gatewayFor(c, { customerPhone: parsed.data.customerPhone });
    } catch (error) {
      if (error instanceof NotConfiguredError) return notConfigured(c);
      if ((error as { code?: unknown } | null)?.code === "NOTIFY_URL_UNAVAILABLE") {
        return fail(c, 503, "NOTIFY_URL_UNAVAILABLE", "The app has no public https address for the payment provider to notify: set publicOrigin");
      }
      throw error;
    }
    if (!gateway) return notConfigured(c);
    const currency = options.currency!;
    try {
      // The amount, the interval and the credits are stored as they are offered now (story 14.38).
      const wanted = {
        userId: ctx.userId,
        planId: plan.id,
        amountMinor: plan.price_cents,
        currency,
        billingInterval: plan.billing_interval,
        credits: paidPlanCredits(credits, plan.id),
      };
      // Said before the customer pays, never a refusal: the time left on another plan is not carried over.
      const replaces = await replacedPlan(c.env.DB, ctx.workspaceId, plan.id);
      const order = await createPlanOrder(c.env.DB, gateway, ctx.workspaceId, wanted, refusal);
      // The order is stored and can be paid: a failed read only leaves this note out.
      const beside = await besideCheckout(c.env.DB, ctx.workspaceId, plan.id).catch(() => {
        console.error(JSON.stringify({ brick: "subscription-plans", event: "checkout_beside_not_read", workspaceId: ctx.workspaceId }));
        return {};
      });
      return c.json(
        {
          order: { orderId: order.orderId, planId: plan.id, amountMinor: plan.price_cents, currency, status: "pending" },
          order_id: order.orderId,
          payment_session_id: order.paymentSessionId,
          ...(replaces ? { replaces_plan: replaces } : {}),
          ...beside,
        },
        201,
      );
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === "NOT_CONFIGURED" || error instanceof NotConfiguredError) return notConfigured(c);
      if (code === "START_PENDING") return startPending(c);
      if (code === "PLAN_MANAGED_BY_PROVIDER" || code === "SUBSCRIPTION_UNPAID") return besideSubscription(c, code, options.recurringSubscriptions === true);
      if (code === "CUSTOMER_DETAILS_REQUIRED") return fail(c, 400, "CUSTOMER_DETAILS_REQUIRED", "customerPhone is required by the payment provider");
      // The provider's own text (and anything secret in it) never reaches the client.
      console.error("POST /subscriptions/checkout: payment gateway error:", error instanceof Error ? error.name : "error");
      return fail(c, 502, "GATEWAY_ERROR", "Payment gateway error");
    }
  });

  // Story 14.12 (beta, test mode): start a recurring subscription. Owner/admin by default (`subscriptions.change`). The answer
  // is the address of the provider's page. No plan changes here: only the provider's signed events do that.
  app.post("/subscriptions/start", async (c) => {
    const denied = await requirePermission(c, PLAN_PERMISSIONS, "subscriptions.change");
    if (denied) return denied;
    if (!options.recurringSubscriptions) return fail(c, 404, "NOT_FOUND", "Not found");
    // The verified workspace and caller only: never a workspace or user the body names.
    const ctx = c.get("ctx");
    if (!ctx) return noWorkspace(c);
    const unavailable = () => recurringUnavailable(c);
    if (!paymentsConfigured || options.paymentEnvironment !== "sandbox") return unavailable();

    const parsed = StartSubscriptionSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "VALIDATION_ERROR", "Invalid planId or returnPath");
    const plan = await planService(c.env.DB).getPlan(parsed.data.planId.trim());
    if (!plan) return fail(c, 404, "PLAN_NOT_FOUND", `There is no plan "${parsed.data.planId.trim().toLowerCase()}".`);
    if (plan.price_cents <= 0 || plan.billing_interval === "one_time")
      return fail(c, 400, "PLAN_NOT_RECURRING", `Plan "${plan.id}" has no monthly or yearly price, so there is nothing to subscribe to.`);
    const back = returnUrlOf(c, parsed.data.returnPath);
    if ("answer" in back) return back.answer;
    try {
      const gateway = gatewayFor(c)?.subscriptions;
      if (!gateway) return unavailable();
      const result = await startSubscription(
        c.env.DB,
        gateway,
        { workspaceId: ctx.workspaceId, userId: ctx.userId, plan, currency: options.currency!, returnUrl: back.url },
        { graceDays, credits },
      );
      if (result.status === "refused") return fail(c, 409, result.code, result.message);
      if (result.status === "started") {
        c.header("cache-control", "no-store");
        return c.json({ url: result.url, plan_id: result.planId, expires_at: result.expiresAt }, 201);
      }
    } catch (error) {
      if (error instanceof NotConfiguredError && error.code === "NOT_CONFIGURED") return unavailable();
      // The provider's own text never reaches the client or the log.
      console.error(JSON.stringify({ brick: "subscription-plans", event: "subscription_start_failed", refused: isProviderRefusal(error) }));
    }
    return fail(c, 502, "GATEWAY_ERROR", "The payment provider did not answer as expected. Nothing was charged by this; try again.");
  });

  // Story 14.12 (beta, test mode): close the provider's payment page before its hour is over, to choose another plan.
  app.post("/subscriptions/start/close", async (c) => {
    const denied = await requirePermission(c, PLAN_PERMISSIONS, "subscriptions.change");
    if (denied) return denied;
    const found = recurringGateway(c);
    if ("answer" in found) return found.answer;
    const workspace = verifiedWorkspace(c);
    if (!workspace) return noWorkspace(c);
    const result = await closeOpenStart(c.env.DB, found.gateway, workspace.id, { graceDays, credits });
    if (result === "closed") return c.json({ closed: true }, 200);
    if (result === "linked")
      return fail(c, 409, "ALREADY_SUBSCRIBED", "The page had been completed, so the subscription was started. Cancel it if it is not wanted.");
    return fail(
      c,
      502,
      "GATEWAY_ERROR",
      "The payment provider did not confirm that the page is closed, so it may still take a payment. Try again; that is safe.",
    );
  });

  // Story 14.12 (beta, test mode): take back a cancel at the period's end, while the period runs. The renewals go on.
  app.post("/subscriptions/resume", async (c) => {
    const denied = await requirePermission(c, PLAN_PERMISSIONS, "subscriptions.change");
    if (denied) return denied;
    const found = recurringGateway(c);
    if ("answer" in found) return found.answer;
    const workspace = verifiedWorkspace(c);
    if (!workspace) return noWorkspace(c);
    const parsed = ResumeSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return fail(c, 400, "VALIDATION_ERROR", "Invalid subscriptionId");
    const result = await resumeAtProvider(c.env.DB, found.gateway, workspace.id, parsed.data.subscriptionId, { graceDays, credits });
    if (result === "done") return c.json({ success: true, subscription: await planService(c.env.DB).getSubscription(workspace.id) }, 200);
    if (result === "nothing") return fail(c, 404, "NO_SUBSCRIPTION", "This workspace has no recurring subscription that can be resumed.");
    if (result === "ended") return fail(c, 409, "SUBSCRIPTION_ENDED", "This subscription has ended at the payment provider. Start a new one.");
    if (result === "unknown") return fail(c, 409, "SUBSCRIPTION_UNKNOWN", "The payment provider does not have this subscription. Ask the app's owner.");
    return fail(
      c,
      502,
      "RESUME_NOT_CONFIRMED",
      "The payment provider did not confirm that the subscription goes on, so it is not certain yet. Try again; that is safe.",
    );
  });

  // Story 14.12 (beta, test mode): a short-lived link to the provider's page for the card and the invoices, for the workspace's
  // own customer. The way back for one whose renewal failed.
  app.post("/subscriptions/portal", async (c) => {
    const denied = await requirePermission(c, PLAN_PERMISSIONS, "subscriptions.change");
    if (denied) return denied;
    const found = recurringGateway(c);
    if ("answer" in found) return found.answer;
    const workspace = verifiedWorkspace(c);
    if (!workspace) return noWorkspace(c);
    const parsed = PortalSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return fail(c, 400, "VALIDATION_ERROR", "Invalid returnPath");
    const back = returnUrlOf(c, parsed.data.returnPath);
    if ("answer" in back) return back.answer;
    const customerId = await portalCustomer(c.env.DB, workspace.id);
    const none = () => fail(c, 404, "NO_SUBSCRIPTION", "This workspace has no customer at the payment provider yet.");
    if (!customerId) return none();
    const notReady = (reason: string) => {
      console.error(JSON.stringify({ brick: "subscription-plans", event: "portal_not_ready", reason }));
      return fail(c, 503, "PORTAL_NOT_READY", "The payment provider's customer portal is not set up for this app. Ask the app's owner.");
    };
    try {
      const { url, planChanges } = await found.gateway.createPortalLink({ customerId, returnUrl: back.url, attemptId: crypto.randomUUID() });
      if (planChanges) return notReady("plan_changes_are_on");
      c.header("cache-control", "no-store");
      return c.json({ url }, 201);
    } catch (error) {
      if (providerUnknown(error) === "customer") return none();
      if (isProviderRefusal(error)) return notReady("refused");
      console.error(JSON.stringify({ brick: "subscription-plans", event: "portal_failed" }));
      return fail(c, 502, "GATEWAY_ERROR", "The payment provider did not answer as expected. Try again.");
    }
  });

  // Cancel subscription. Owner/admin by default (story 0.6; story 3.4: `subscriptions.cancel`).
  app.post("/subscriptions/cancel", async (c) => {
    const denied = await requirePermission(c, PLAN_PERMISSIONS, "subscriptions.cancel");
    if (denied) return denied;
    // The verified workspace only (story 3.2): never a workspace the caller named.
    const workspace = verifiedWorkspace(c);
    if (!workspace) return noWorkspace(c);

    let body: unknown = {};
    try {
      body = await c.req.json();
    } catch {
      // Body is optional
    }

    const parsed = CancelPlanSchema.safeParse(body);
    const immediately = parsed.success ? parsed.data.immediately : false;
    const named = parsed.success ? parsed.data.subscriptionId : undefined;
    // A body that cannot be read cancels the plan in force at its end, as before; but never when another subscription was meant.
    const said = body as { subscriptionId?: unknown; paidOncePlanId?: unknown } | null;
    const planId = parsed.success ? parsed.data.paidOncePlanId?.trim().toLowerCase() : undefined;
    if ((!parsed.success && (said?.subscriptionId !== undefined || said?.paidOncePlanId !== undefined)) || (named !== undefined && planId !== undefined))
      return fail(c, 400, "VALIDATION_ERROR", "Invalid subscriptionId, paidOncePlanId or immediately");

    const service = planService(c.env.DB);
    const unsettled = await unsettledStart(c, workspace.id);
    if (unsettled) return unsettled;
    if (named !== undefined && !(await service.hasLink(workspace.id, named)))
      return fail(c, 404, "NO_SUBSCRIPTION", "This workspace has no such subscription.");
    let done: Awaited<ReturnType<PlanService["cancel"]>> | SubscriptionManagedError;
    try {
      done = await service.cancel(workspace.id, immediately, named, { strict: true, ...(planId === undefined ? {} : { planId }) }).catch(managedAtProvider);
    } catch (error) {
      if (!(error instanceof CancelTargetError)) throw error;
      return fail(
        c,
        409,
        error.code,
        error.code === "PLAN_NOT_IN_FORCE"
          ? "This plan is not one that was paid once and still runs, so nothing was canceled."
          : "This workspace pays for more than one plan. Say which one ends now: subscriptionId for a recurring subscription, paidOncePlanId for a plan paid once. Nothing was canceled.",
        error.subscriptions.length > 0 ? { subscriptions: error.subscriptions } : {},
      );
    }
    if (done instanceof SubscriptionManagedError) {
      const refusal = await endThere(c, workspace.id, done, immediately);
      if (refusal) return refusal;
      done = { canceled: true, goesOn: await service.goesOnBeside(workspace.id, done.subscriptions) };
    }
    // Story 3.2: the answer also carries the subscription as it now stands.
    // Story 14.12: said when another subscription, which this did not end, goes on being charged for at the provider.
    const goesOn = done.goesOn.length > 0 ? { other_subscription_goes_on: true, other_subscriptions: done.goesOn } : {};
    return c.json({ success: done.canceled, subscription: await service.getSubscription(workspace.id), ...goesOn }, 200);
  });

  return app;
}

const startPending = (c: Ctx) =>
  fail(
    c,
    409,
    "START_PENDING",
    "A recurring subscription is being started for this workspace, so nothing was changed or sold. Finish it, close its page (POST /subscriptions/start/close), or try again when it has expired.",
  );

const besideSubscription = (c: Ctx, code: CheckoutRefusal, recurring: boolean) =>
  fail(
    c,
    409,
    code,
    code === "PLAN_MANAGED_BY_PROVIDER"
      ? "A recurring subscription at the payment provider already pays for this plan or a higher one, so nothing was charged."
      : "This workspace has a recurring subscription that has not ended at the payment provider and has no confirmed payment for now. The provider may still charge for it, so nothing was sold. " +
          (recurring
            ? "If its payment failed, change the card or pay the open invoice (POST /subscriptions/portal, or the invoice the provider sent): the plan comes back then. Otherwise cancel it first (POST /subscriptions/cancel), and try again."
            : "If its payment failed, pay the open invoice the provider sent: the plan comes back then. Otherwise ask the app's owner to cancel it at the provider, and try again."),
  );

function managedAtProvider(error: unknown): SubscriptionManagedError {
  if (error instanceof SubscriptionManagedError) return error;
  throw error;
}
const recurringUnavailable = (c: Ctx) =>
  fail(
    c,
    503,
    "NOT_CONFIGURED",
    'NOT_CONFIGURED: recurring subscriptions need Stripe, a payment currency and the "sandbox" environment with a test-mode key; nothing was started or changed.',
  );
/** Nothing is certain: neither that it was canceled nor that it goes on. The ids let a repeat mean the same subscription. */
const notConfirmed = (c: Ctx, subscriptions: readonly string[]) =>
  fail(
    c,
    502,
    "CANCEL_NOT_CONFIRMED",
    "The payment provider did not confirm that the subscription is canceled, so it is not certain yet and it may go on charging. Try again; that is safe.",
    { unconfirmed_subscriptions: subscriptions },
  );
/** No test-mode gateway is configured, or the provider does not have the subscription, so it cannot be ended from here. */
const cancelElsewhere = (c: Ctx, tried: readonly string[] = []) =>
  fail(
    c,
    409,
    "CANCEL_AT_PROVIDER",
    tried.length > 1
      ? "The payment provider does not have one of these subscriptions, so it could not be canceled from here; others may have been, and then the plan may be another one now. Ask the app's owner."
      : "The payment provider goes on charging for this subscription until it is canceled there. Cancel it at the payment provider; nothing was changed here.",
    tried.length > 1 ? { unconfirmed_subscriptions: tried } : {},
  );

/** The workspace the workspace middleware verified (`ctx`), or none. */
function verifiedWorkspace(c: Ctx): { id: string } | undefined {
  const ctx = c.get("ctx");
  return ctx ? { id: ctx.workspaceId } : undefined;
}
