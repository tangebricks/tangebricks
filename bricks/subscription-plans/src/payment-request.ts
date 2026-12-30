import type { PaymentGateway } from "@tangebricks/sdk";

/**
 * Story 3.7: what this brick hands a configured gateway resolver for one request. Written out here (structurally the
 * same as `@tangebricks/gateway-adapters`' `PaymentGatewayRequest`) so this brick never imports a provider package.
 */
interface PaymentGatewayRequest {
  provider: string | undefined;
  environment: string | undefined;
  env: unknown;
  notifyUrl: string;
  customerPhone?: string | undefined;
  webhookSecretName?: string | undefined;
}
export type PaymentGatewayResolver = (request: PaymentGatewayRequest) => PaymentGateway;

/** Story 3.7: this brick's own Worker secret for a Stripe webhook endpoint's signing secret (falls back to the shared one). */
export const WEBHOOK_SECRET_NAME = "PX_PLANS_WEBHOOK_SECRET";
