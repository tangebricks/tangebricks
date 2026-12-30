// Story 14.12: a payment provider that keeps pages and subscriptions, for the tests of canceling, resuming, closing a page and
// the portal. Made from Stripe's documentation, not recorded.
import type { PaymentGateway, SubscriptionGateway, SubscriptionStartInput, SubscriptionStartState } from "@tangebricks/sdk";
import { at } from "./billing.ts";

export const providerFailure = (more: object = {}) => Object.assign(new Error("PROVIDER_ERROR: provider text"), { code: "PROVIDER_ERROR", ...more });
const never = () => Promise.reject(providerFailure());

/** The calls that change something, at a provider that carries out none of them. */
export const changesNothing: Pick<SubscriptionGateway, "endAtPeriodEnd" | "endNow" | "resume" | "expireStart" | "createPortalLink"> = {
  endAtPeriodEnd: never,
  endNow: never,
  resume: never,
  expireStart: never,
  createPortalLink: never,
};

export interface Subscription {
  customerId: string;
  ended: string | null;
  endsAt: string | null;
  /** The end of the period that runs now. */
  periodEnd: string;
}

export class Provider {
  readonly calls: string[] = [];
  readonly attempts: string[] = [];
  readonly subs = new Map<string, Subscription>();
  readonly pages = new Map<string, { input: SubscriptionStartInput; state: SubscriptionStartState }>();
  /** What goes wrong with a call, by its name: it is lost after it was carried out, or it never arrives; "unknown" is a definite 404. */
  readonly faults = new Map<string, "lost" | "down" | "unknown" | "refused">();
  /** Runs once, after the named call was carried out and before its answer arrives. */
  readonly during = new Map<string, () => Promise<unknown>>();
  planChanges = false;

  add(id: string, customerId = "cus_ws_a", more: Partial<Subscription> = {}) {
    this.subs.set(id, { customerId, ended: null, endsAt: null, periodEnd: at(30), ...more });
  }
  page() {
    return [...this.pages.values()].at(-1)!;
  }
  /** The customer pays on the page; no notice is sent. */
  complete(subscriptionId = "sub_new") {
    const { input, state } = this.page();
    Object.assign(state, { status: "complete", url: null, subscriptionId });
    this.add(subscriptionId, input.customerId);
  }

  private async call<T>(name: string, attemptId: string | null, work: () => T): Promise<T> {
    this.calls.push(name);
    if (attemptId !== null) this.attempts.push(attemptId);
    const fault = this.faults.get(name);
    if (fault === "down") throw providerFailure();
    if (fault === "unknown") throw providerFailure({ refused: true, unknown: "asked" });
    if (fault === "refused") throw providerFailure({ refused: true, unknown: null });
    const answer = work();
    const hook = this.during.get(name);
    this.during.delete(name);
    await hook?.();
    if (fault === "lost") throw providerFailure();
    return answer;
  }
  private sub(id: string): Subscription {
    const found = this.subs.get(id);
    if (!found) throw providerFailure({ refused: true, unknown: "asked" });
    return found;
  }
  /** One that has ended cannot be changed any more. */
  private running(id: string): Subscription {
    const found = this.sub(id);
    if (found.ended) throw providerFailure({ refused: true, unknown: "asked" });
    return found;
  }

  readonly subscriptions: SubscriptionGateway = {
    createCustomer: ({ workspaceId }) => this.call("customer", null, () => ({ customerId: `cus_${workspaceId}` })),
    startSubscription: (input) =>
      this.call("start", null, () => {
        if (!this.pages.has(input.startId)) {
          const sessionId = `cs_${this.pages.size + 1}`;
          const state = { sessionId, status: "open" as const, url: `https://pay.example/${sessionId}`, subscriptionId: null, customerId: input.customerId };
          this.pages.set(input.startId, { input, state });
        }
        return { ...this.pages.get(input.startId)!.state };
      }),
    fetchStart: (sessionId) => this.call("fetchStart", null, () => ({ ...[...this.pages.values()].find((p) => p.state.sessionId === sessionId)!.state })),
    fetchSubscription: (subscriptionId) =>
      this.call("fetch", null, () => {
        const { customerId, ended, endsAt, periodEnd } = this.sub(subscriptionId);
        const planned = ended ? null : endsAt;
        return {
          subscriptionId,
          customerId,
          ended: ended !== null,
          endedAt: ended,
          endsAt: planned,
          renews: !ended && !(planned !== null && planned <= periodEnd),
        };
      }),
    endAtPeriodEnd: ({ subscriptionId, attemptId }) =>
      this.call("endAtPeriodEnd", attemptId, () => {
        const sub = this.running(subscriptionId);
        sub.endsAt = sub.periodEnd;
      }),
    endNow: (subscriptionId) =>
      this.call("endNow", null, () => {
        this.running(subscriptionId).ended = new Date().toISOString();
      }),
    resume: ({ subscriptionId, attemptId }) =>
      this.call("resume", attemptId, () => {
        this.running(subscriptionId).endsAt = null;
      }),
    expireStart: ({ sessionId, attemptId }) =>
      this.call("expire", attemptId, () => {
        const { state } = [...this.pages.values()].find((p) => p.state.sessionId === sessionId)!;
        if (state.status !== "open") throw providerFailure({ refused: true, unknown: null });
        Object.assign(state, { status: "expired", url: null });
      }),
    createPortalLink: ({ customerId, returnUrl, attemptId }) =>
      this.call("portal", attemptId, () => ({
        url: `https://portal.example/${customerId}?back=${encodeURIComponent(returnUrl)}`,
        planChanges: this.planChanges,
      })),
  };
  /** What the webhook's signature check answers next. */
  verified: unknown = { kind: "invalid" };
  readonly gateway = {
    createOrder: async () => ({ providerRef: "ref", paymentSessionId: "ps" }),
    fetchOrder: never,
    verifyWebhook: async () => ({ kind: "ignored" }),
    verifySubscriptionWebhook: async () => this.verified,
    subscriptions: this.subscriptions,
  } as unknown as PaymentGateway;
}
