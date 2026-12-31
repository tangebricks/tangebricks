import { Hono, type Context } from "hono";
import { z } from "zod";
import {
  NotConfiguredError,
  checkGatewayOrder,
  isPaymentCurrency,
  paymentNotifyUrl,
  readBoundedText,
  requirePermission,
  type GatewayOrder,
  type PaymentGateway,
  type WebhookVerification,
} from "@tangebricks/sdk";
import { CheckoutService, calculateTax, type GatewayType } from "./checkout.ts";
import { checkoutMiddleware, type CheckoutEnv } from "./middleware.ts";
import { CHECKOUT_PERMISSIONS } from "./permissions.ts";

export interface CheckoutRoutesOptions {
  /**
   * Story 2.3: the payment provider (any `PaymentGateway`, the same shape credit-wallet takes). Optional: without one
   * sessions get a placeholder URL as before and `/checkout/webhook` answers 503 NOT_CONFIGURED. With one, a session
   * creates the provider order (for its total, in the smallest unit of its currency) and returns the provider's
   * payment session id, and the session is completed only by a verified webhook.
   */
  gateway?: PaymentGateway;
  /**
   * Story 2.3: the currency gateway sessions are priced in (ISO 4217, upper case; the assembler fills it from the
   * `paymentCurrency` setting, empty by default). Required with a gateway: without it session creation and the webhook
   * answer 503 NOT_CONFIGURED. A request body's currency must equal it.
   */
  currency?: string;
  /**
   * Story 3.6: builds a real provider's gateway per request from configuration (the assembler passes
   * `resolvePaymentGateway` from `@tangebricks/gateway-adapters/configured` when `paymentProvider` is set). Used only when no
   * `gateway` is passed. Its keys come from the Worker's secrets in `env`, never from options.
   */
  gatewayResolver?: PaymentGatewayResolver;
  /** Story 3.6: the provider the resolver builds ("cashfree" or "stripe"); empty means none. */
  paymentProvider?: string;
  /** Story 3.6: "sandbox" (test mode) or "production" (live keys). Production is never assumed. */
  paymentEnvironment?: string;
  /** Story 3.6: the app's public origin the provider is told to notify. Empty: the request's host, always over https. */
  publicOrigin?: string;
}

/** Story 3.6: this brick's own Worker secret for a Stripe webhook endpoint's signing secret (falls back to the shared one). */
const WEBHOOK_SECRET_NAME = "PX_CHECKOUT_WEBHOOK_SECRET";

/**
 * Story 3.6: what checkout hands a configured gateway resolver for one request, written out here (structurally the same
 * as `@tangebricks/gateway-adapters`' `PaymentGatewayRequest`) so this brick never imports a provider package.
 */
interface PaymentGatewayRequest {
  provider: string | undefined;
  environment: string | undefined;
  env: unknown;
  notifyUrl: string;
  customerPhone?: string | undefined;
  webhookSecretName?: string | undefined;
}
type PaymentGatewayResolver = (request: PaymentGatewayRequest) => PaymentGateway;

/** The most line items one gateway session may have (sessions without a gateway are not capped, as before). */
const MAX_LINE_ITEMS = 50;
/** Checkout ids this brick generates; a provider event naming anything else is another brick's. */
const SESSION_ID = /^cs_[0-9a-f]{32}$/;

/** The session line items are copied onto the invoice, whose column holds at most this many characters. */
const MAX_LINE_ITEMS_JSON = 4096;

function notConfigured(c: Context<CheckoutEnv>) {
  return c.json({ error: "NOT_CONFIGURED: no payment gateway or payment currency is configured for checkout.", code: "NOT_CONFIGURED" }, 503);
}

const LineItemSchema = z.object({
  description: z.string().min(1).max(255),
  quantity: z.number().int().min(1).max(1_000_000),
  unitAmountCents: z.number().int().min(0).max(1_000_000_000_000),
});

export const CreateSessionSchema = z.object({
  amountCents: z.number().int().min(0).optional(),
  currency: z.string().length(3).optional(),
  gateway: z.enum(["stripe", "lemonsqueezy", "cashfree", "paddle", "custom"]).optional(),
  // Bounded like the table's CHECKs, so a session is refused here, before any provider order exists.
  customerEmail: z.string().email().max(255).optional(),
  countryCode: z.string().length(2).optional(),
  lineItems: z.array(LineItemSchema).min(1),
  metadata: z
    .record(z.string(), z.unknown())
    .refine((m) => JSON.stringify(m).length <= 2048, "metadata is too large (at most 2048 characters of JSON)")
    .optional(),
  // Story 3.6: some providers (Cashfree) refuse an order without the customer's phone; passed on, never stored.
  customerPhone: z
    .string()
    .regex(/^\+?[0-9]{8,15}$/)
    .optional(),
});

export function createCheckoutRoutes(options: CheckoutRoutesOptions = {}): Hono<CheckoutEnv> {
  const app = new Hono<CheckoutEnv>();
  const configuredProvider = typeof options.paymentProvider === "string" && options.paymentProvider.trim().length > 0;
  // A host's own gateway, or (story 3.6) one built per request from configuration and the Worker's secrets.
  const hasGateway = Boolean(options.gateway) || (Boolean(options.gatewayResolver) && configuredProvider);
  // With a gateway, payments also need a configured currency; either missing is NOT_CONFIGURED, never a default.
  const paymentsConfigured = hasGateway && isPaymentCurrency(options.currency);
  /** Throws NotConfiguredError when the configured provider is missing a secret or a setting. */
  const gatewayFor = (c: Context<CheckoutEnv>, forOrder?: { customerPhone: string | undefined }): PaymentGateway | undefined => {
    if (options.gateway) return options.gateway;
    if (!options.gatewayResolver || !configuredProvider) return undefined;
    const webhookPath = new URL(c.req.url).pathname.replace(/\/checkout\/[^/]+$/, "/checkout/webhook");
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

  app.use("*", checkoutMiddleware);

  // Story 2.3: the provider's payment notification. The provider calls it, so it has no user and no workspace and is
  // not behind the workspace guard (the manifest's guardPaths leave it out); the signature over the raw body is its
  // authentication. A verified webhook only names a session: the provider order is re-fetched and must match the
  // session's id, total, currency and customer before the session is completed and its invoice issued, once.
  // Answers: 200 for recorded, already processed, not paid yet or an unknown session; 401 bad signature; 409 mismatch;
  // 502 when the provider could not be asked.
  app.post("/checkout/webhook", async (c) => {
    if (!paymentsConfigured) return notConfigured(c);
    // Bounded before any HMAC: a declared or actual body over 64 KiB is refused.
    const rawBody = await readBoundedText(c.req.raw);
    if (rawBody === null) return c.json({ error: "Webhook body too large" }, 413);
    let verified: WebhookVerification;
    let paymentGateway: PaymentGateway | undefined;
    try {
      paymentGateway = gatewayFor(c);
      if (!paymentGateway) return notConfigured(c);
      verified = await paymentGateway.verifyWebhook(rawBody, c.req.raw.headers);
    } catch (error) {
      if (error instanceof NotConfiguredError) return notConfigured(c);
      console.error("POST /checkout/webhook: signature check failed:", error instanceof Error ? error.name : "error");
      return c.json({ error: "Webhook verification failed" }, 500);
    }
    if (verified.kind === "invalid") {
      // Story 3.6: every refused webhook leaves a log row, holding no header, body or secret.
      console.warn("checkout-gateway: payment webhook refused: missing, forged or stale signature");
      return c.json({ error: "Invalid webhook signature" }, 401);
    }
    // Correctly signed but not about an order: acknowledged, so the provider stops retrying.
    if (verified.kind === "ignored") return c.json({ received: true, status: "ignored" }, 200);
    // An id that is not a checkout session id is another brick's order on the same provider account (the wallet's,
    // say): not ours, so acknowledged quietly.
    if (!SESSION_ID.test(verified.orderId)) return c.json({ received: true, status: "ignored" }, 200);

    const service = c.get("checkoutService") || new CheckoutService(c.env.DB);
    const session = await service.findSessionForPayment(verified.orderId);
    if (!session) {
      // A signed event for a session this brick never recorded (an orphan provider order, or another brick's).
      // Acknowledged so the provider stops retrying, but loudly, so it can be reconciled.
      console.error(
        `checkout-gateway: signed payment webhook for an unknown session (order ${verified.orderId}, provider ref ${verified.providerRef ?? "none"})`,
      );
      return c.json({ received: true, status: "ignored" }, 200);
    }
    if (session.status === "completed") return c.json({ received: true, status: "already_processed" }, 200);
    if (session.status !== "pending") return c.json({ received: true, status: session.status }, 200);

    let order: GatewayOrder;
    try {
      order = await paymentGateway.fetchOrder(session.id, session.provider_ref ?? undefined);
    } catch {
      return c.json({ error: "Could not verify with payment gateway" }, 502);
    }
    // Story 3.7: the provider does not show the order paid yet (its webhook can arrive first): not 2xx, so it retries.
    if (order.status !== "PAID")
      return c.json({ error: "The provider does not show this order paid yet", code: "PAYMENT_NOT_CONFIRMED", status: order.status }, 409);
    const check = checkGatewayOrder(
      { orderId: session.id, amountMinor: session.total_cents, currency: session.currency, customerId: session.customer_id ?? "" },
      order,
    );
    if (!check.ok) {
      // Names the field only, never a value from the provider.
      console.warn(`checkout payment verification mismatch on ${check.field} for session ${session.id}`);
      return c.json({ error: "Payment verification failed", status: "verification_mismatch" }, 409);
    }

    const recorded = await service.recordVerifiedPayment(session.workspace_id, session.id);
    if (recorded.status === "recorded") return c.json({ received: true, status: "PAID", invoiceId: recorded.invoiceId }, 200);
    return c.json({ received: true, status: recorded.status }, 200);
  });

  // POST /checkout/sessions. Story 14.46: `sessions.create`, every member by default; checked before the body is read.
  app.post("/checkout/sessions", async (c) => {
    const ctx = c.get("ctx");
    if (!ctx) return c.json({ error: "Missing workspace context" }, 400);
    const denied = await requirePermission(c, CHECKOUT_PERMISSIONS, "sessions.create");
    if (denied) return denied;
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const parsed = CreateSessionSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues.map((i) => i.message).join(", ") }, 400);
    }

    const workspaceId = ctx.workspaceId;
    let currency = parsed.data.currency;
    let amountCents = parsed.data.amountCents;
    let paymentGateway: PaymentGateway | undefined;
    if (hasGateway) {
      // Story 2.3: the currency is the configured one, never the client's; a body currency must agree with it.
      if (!paymentsConfigured) return notConfigured(c);
      if (currency !== undefined && currency.toUpperCase() !== options.currency) return c.json({ error: `currency must be ${options.currency}` }, 400);
      currency = options.currency!;
      // The provider is charged the server-computed line-item total plus tax; a different client amount is refused.
      const subtotal = parsed.data.lineItems.reduce((acc, item) => acc + item.quantity * item.unitAmountCents, 0);
      if (amountCents !== undefined && amountCents !== subtotal) return c.json({ error: "amountCents must equal the line items' total" }, 400);
      amountCents = undefined;
      // The line items are copied onto the invoice, whose column holds at most this many characters.
      if (parsed.data.lineItems.length > MAX_LINE_ITEMS) return c.json({ error: `At most ${MAX_LINE_ITEMS} line items` }, 400);
      if (JSON.stringify(parsed.data.lineItems).length > MAX_LINE_ITEMS_JSON) return c.json({ error: "Too many line items" }, 400);
      // The provider is asked for a safe, positive whole amount or nothing at all.
      const total = Number.isSafeInteger(subtotal) ? subtotal + calculateTax(subtotal, parsed.data.countryCode).taxCents : Number.NaN;
      if (!Number.isSafeInteger(total) || total <= 0) return c.json({ error: "The session total must be a positive whole amount" }, 400);
      try {
        paymentGateway = gatewayFor(c, { customerPhone: parsed.data.customerPhone });
      } catch (error) {
        if (error instanceof NotConfiguredError) return notConfigured(c);
        if ((error as { code?: unknown } | null)?.code === "NOTIFY_URL_UNAVAILABLE") {
          return c.json(
            { error: "The app has no public https address for the payment provider to notify: set publicOrigin", code: "NOTIFY_URL_UNAVAILABLE" },
            503,
          );
        }
        throw error;
      }
    }

    const service = c.get("checkoutService") || new CheckoutService(c.env.DB);
    let session;
    try {
      session = await service.createSession(
        {
          workspaceId,
          amountCents,
          currency,
          gateway: parsed.data.gateway as GatewayType | undefined,
          customerEmail: parsed.data.customerEmail,
          countryCode: parsed.data.countryCode,
          lineItems: parsed.data.lineItems,
          metadata: parsed.data.metadata,
          customerId: ctx.userId,
        },
        paymentGateway,
      );
    } catch (error) {
      if (!paymentGateway) throw error;
      if ((error as { code?: unknown } | null)?.code === "CUSTOMER_DETAILS_REQUIRED") {
        return c.json({ error: "customerPhone is required by the payment provider", code: "CUSTOMER_DETAILS_REQUIRED" }, 400);
      }
      // The provider's own text (and anything secret in it) never reaches the client; no session was recorded.
      console.error("POST /checkout/sessions: payment gateway error:", error instanceof Error ? error.name : "error");
      return c.json({ error: "Payment gateway error" }, 502);
    }

    return c.json({ session }, 201);
  });

  // GET /checkout/sessions/:id. Story 14.46: `sessions.read`, owner or admin by default; without it the caller reads a
  // session they started, and any other id, existing or not, is the same 403.
  app.get("/checkout/sessions/:id", async (c) => {
    const ctx = c.get("ctx");
    if (!ctx) return c.json({ error: "Missing workspace context" }, 400);
    const sessionId = c.req.param("id");
    const service = c.get("checkoutService") || new CheckoutService(c.env.DB);
    // Another workspace's session id is "not found", the same as an id that does not exist.
    const stored = await service.getSession(ctx.workspaceId, sessionId);
    const denied = await requirePermission(c, CHECKOUT_PERMISSIONS, "sessions.read");
    if (denied) {
      if (!stored || stored.customer_id === null || stored.customer_id !== ctx.userId) return denied;
      const { provider_ref: _ref, line_items_json: _items, ...own } = stored;
      return c.json({ session: own }, 200);
    }

    if (!stored) {
      return c.json({ error: "Session not found" }, 404);
    }

    return c.json({ session: stored }, 200);
  });

  // Story 0.9 (audit risk 7): there is no "complete" route. A session id is not proof of payment, so a
  // session changes state, and an invoice is issued, only from a verified payment-provider webhook
  // (`POST /checkout/webhook`, story 2.3, which needs a configured gateway).

  // GET /checkout/invoices. Story 14.46: `invoices.read`, owner or admin by default.
  app.get("/checkout/invoices", async (c) => {
    const ctx = c.get("ctx");
    if (!ctx) return c.json({ error: "Missing workspace context" }, 400);
    const denied = await requirePermission(c, CHECKOUT_PERMISSIONS, "invoices.read");
    if (denied) return denied;
    const workspaceId = ctx.workspaceId;

    const service = c.get("checkoutService") || new CheckoutService(c.env.DB);
    const invoices = await service.listInvoices(workspaceId);

    return c.json({ invoices }, 200);
  });

  // GET /checkout/invoices/:id: `invoices.read`, as the list.
  app.get("/checkout/invoices/:id", async (c) => {
    const ctx = c.get("ctx");
    if (!ctx) return c.json({ error: "Missing workspace context" }, 400);
    const denied = await requirePermission(c, CHECKOUT_PERMISSIONS, "invoices.read");
    if (denied) return denied;
    const invoiceId = c.req.param("id");
    const service = c.get("checkoutService") || new CheckoutService(c.env.DB);
    const invoice = await service.getInvoice(ctx.workspaceId, invoiceId);

    if (!invoice) {
      return c.json({ error: "Invoice not found" }, 404);
    }

    return c.json({ invoice }, 200);
  });

  return app;
}
