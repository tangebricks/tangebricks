/** What the page about plans has to know and the app's API does not say. `account` filled it in from project.json: keep it the same. */
export const planSettings: { currency: string | null; subscriptions: boolean | null } = {
  /** `paymentCurrency` of subscription-plans, such as "EUR". While it is empty the page shows no prices. */
  currency: __CURRENCY__,
  /** `recurringSubscriptions` of subscription-plans: people can start a plan that is charged again and again. */
  subscriptions: __SUBSCRIPTIONS__,
};

/**
 * Buying a plan that is paid once (`POST /subscriptions/checkout`): that needs the payment provider's own script, which
 * this page does not load. To sell plans like that, allow the script in the content security policy of
 * src/ejected-assets.ts, make the order here, open the provider's payment with its `payment_session_id`, and answer true.
 * Until then the page says that such a plan cannot be bought here.
 */
export const payOnce: ((plan: { id: string; name: string }) => Promise<boolean>) | undefined = undefined;
