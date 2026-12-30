/**
 * Story 14.12 (beta): starting a recurring subscription at a payment provider, in neutral terms. An adapter that can do it
 * sets `PaymentGateway.subscriptions`; the brick decides who may start one, for which plan and price, and what it means.
 */
export interface SubscriptionStartInput {
  /** The brick's own random id. A repeat with the same id has to carry the same values, and starts nothing new. */
  startId: string;
  /** The provider's customer, from `createCustomer`. */
  customerId: string;
  planName: string;
  /** In the currency's minor unit, for each interval. */
  amountMinor: number;
  currency: string;
  interval: "month" | "year";
  /** Where the provider's page sends the customer, paid or not. It proves nothing. */
  returnUrl: string;
  /** ISO 8601. After it the page takes no payment. */
  expiresAt: string;
}

/** What the provider says about one start now. */
export interface SubscriptionStartState {
  sessionId: string;
  status: "open" | "complete" | "expired";
  /** The provider's page, while it is open. */
  url: string | null;
  subscriptionId: string | null;
  customerId: string | null;
}

/** A signed notice about a start: the customer completed the provider's page, or it expired. */
export interface SubscriptionStartNotice {
  type: "completed" | "expired";
  /** The reference the start carried. A visitor may be able to choose it elsewhere at the provider, so it proves nothing alone. */
  startId: string;
  sessionId: string;
  subscriptionId: string | null;
  customerId: string | null;
  live: boolean;
}

/** What the provider says about one subscription now. */
export interface SubscriptionState {
  subscriptionId: string;
  customerId: string | null;
  /** It is over for good, so nothing more is charged for it. */
  ended: boolean;
  /** ISO 8601, when it ended, if the provider says so. */
  endedAt: string | null;
  /** ISO 8601, when the provider is set to end it, if it is. Null: it goes on. */
  endsAt: string | null;
  /** Another period will be charged for: it has not ended, and is not set to end by the end of the period that runs now. */
  renews: boolean;
}

export interface SubscriptionGateway {
  /**
   * The provider's customer for a workspace. A repeat within a day answers the same one. `replaces`: a customer of the
   * workspace that the provider does not know any more, so another one is needed.
   */
  createCustomer(input: { workspaceId: string; replaces?: string }): Promise<{ customerId: string }>;
  startSubscription(input: SubscriptionStartInput): Promise<SubscriptionStartState>;
  fetchStart(sessionId: string): Promise<SubscriptionStartState>;
  fetchSubscription(subscriptionId: string): Promise<SubscriptionState>;
  /*
   * The calls below change something at the provider and answer nothing about it: ask with `fetchSubscription` or `fetchStart`
   * afterwards, also when one threw. `attemptId` is the brick's own random id for this one try. It has to be a new one each time: under
   * a repeated one the provider repeats its first answer, and a second cancel after a resume would do nothing.
   */
  /** Stops the renewals. What was paid for runs to its end. */
  endAtPeriodEnd(input: { subscriptionId: string; attemptId: string }): Promise<void>;
  /** Ends it now, for good. Nothing is refunded, and an open invoice is not collected any more. */
  endNow(subscriptionId: string): Promise<void>;
  /** Takes back an end that is planned and has not come yet. */
  resume(input: { subscriptionId: string; attemptId: string }): Promise<void>;
  /** Closes a page that is open, so that it takes no payment. */
  expireStart(input: { sessionId: string; attemptId: string }): Promise<void>;
  /**
   * A short-lived link to the provider's own page where a customer changes the card and sees the invoices. `planChanges`: the
   * page would let the customer change the plan as well, which the brick does not follow.
   */
  createPortalLink(input: { customerId: string; returnUrl: string; attemptId: string }): Promise<{ url: string; planChanges: boolean }>;
}

/** An adapter's error when the provider refused the call for good, so nothing was made. Any other error may follow a call that was carried out. */
export const isProviderRefusal = (error: unknown): boolean => (error as { refused?: unknown } | null)?.refused === true;

/**
 * What an adapter's error says the provider definitely does not have, or null: "asked" is the page or subscription that was
 * asked for, "customer" the customer a call named. The key was accepted, so this is no outage; it may be the key of another account.
 */
export const providerUnknown = (error: unknown): "asked" | "customer" | null => {
  const unknown = (error as { unknown?: unknown } | null)?.unknown;
  return unknown === "asked" || unknown === "customer" ? unknown : null;
};
