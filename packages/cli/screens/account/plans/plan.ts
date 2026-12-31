import type { ApiAnswer } from "../../client/api.ts";
import { api, ask } from "../frame/api.ts";
import { go, load } from "../frame/app.ts";
import type { Page, Screen } from "../frame/app.ts";
import { button, form, h, say, text, when } from "../frame/ui.ts";
import { COMMON, bold, choice, enc, inWorkspace, isAdmin, line, uncertain, named, refusal, sure, withChoices } from "../workspaces/parts.ts";
import type { Workspace } from "../workspaces/parts.ts";
import { payOnce, planSettings } from "./settings.ts";

interface Plan {
  id: string;
  name: string;
  price_cents: number;
  billing_interval: "month" | "year" | "one_time";
  features: Record<string, string | number | boolean>;
}
const readNow = () => api.get("/api/subscriptions/current");
type Now = Extract<Awaited<ReturnType<typeof readNow>>, { ok: true }>["data"];

/** A price of the app: whole numbers of the currency's smallest part, such as cents. Undefined while the currency is not known. */
function price({ price_cents, billing_interval }: Plan): string | undefined {
  if (price_cents === 0) return "Free";
  try {
    const money = new Intl.NumberFormat(undefined, { style: "currency", currency: planSettings.currency ?? "" });
    const amount = money.format(price_cents / 10 ** (money.resolvedOptions().maximumFractionDigits ?? 2));
    return `${amount} ${{ month: "for a month", year: "for a year", one_time: "once" }[billing_interval]}`;
  } catch {
    return undefined;
  }
}

/** What a plan has, from the names and values the app gave its features. */
const features = (plan: Plan): string =>
  Object.entries(plan.features)
    .filter(([, value]) => value !== false)
    .map(([name, value]) => (value === true ? name.replace(/_/g, " ") : `${name.replace(/_/g, " ")}: ${value}`))
    .join(", ");

const WORDS: Record<string, string> = {
  ...COMMON,
  PLAN_NOT_FOUND: "This plan is not there any more. Load the page again.",
  PAYMENT_REQUIRED: "This plan has to be paid for first. Nothing was changed.",
  PLAN_MANAGED_BY_PROVIDER: "The plan you have is charged again and again. Cancel it first. Nothing was changed.",
  PLAN_STILL_PAID: "The plan you have is still paid for. Start this one when it is over. Nothing was charged.",
  CHECKOUT_PENDING: "Another payment for a plan is on its way. Wait a few minutes, then load the page again. Nothing was charged by this.",
  NOT_CONFIGURED: "This app cannot take payments yet. Nothing was changed or charged.",
  NOTIFY_URL_UNAVAILABLE: "This app cannot take payments yet. Nothing was changed or charged.",
  PORTAL_NOT_READY: "The page for the card and the invoices is not ready yet. Ask the people who run this app.",
  NO_SUBSCRIPTION: "There is nothing like that for this workspace at the payment company. Nothing was changed.",
  SUBSCRIPTION_ENDED: "This plan is over at the payment company. Start a new one.",
  SUBSCRIPTION_UNKNOWN: "The payment company does not know this plan. Ask the people who run this app.",
  CANCEL_NOT_CONFIRMED: "The payment company did not confirm it, so the plan may go on and be charged. You can safely try again.",
  CANCEL_AT_PROVIDER: "This plan cannot be canceled here, so it goes on and is charged. Ask the people who run this app to cancel it.",
  CANCEL_TARGET_NEEDED: "This workspace pays for more than one plan. Load the page again and choose which one. Nothing was canceled.",
  RESUME_NOT_CONFIRMED: "The payment company did not confirm it, so the plan may still end. You can safely try again.",
  GATEWAY_ERROR: "The payment company did not answer, so nothing is certain. You can safely try again.",
};

/** Whether nobody knows what happened: no answer, or a failure this page has no words for. */
const lost = (answer: ApiAnswer<unknown>): boolean => !answer.ok && uncertain(answer) && !WORDS[answer.error.code];

/** Opens a page of the payment company: only the address the app answered, and only a safe one. */
function leaveFor(answer: ApiAnswer<{ url: string }>): string | undefined {
  if (!answer.ok) return refusal(answer, WORDS);
  let url: URL | undefined;
  try {
    url = new URL(answer.data.url);
  } catch {
    // Not an address: said below.
  }
  if (url?.protocol !== "https:") return "The app answered no safe address for the payment, so nothing was opened. Nothing was charged.";
  window.location.assign(url.href);
  return undefined;
}

export const plan: Screen = {
  name: "plan",
  title: "Plan",
  for: "signed-in",
  async show(page) {
    const workspace = await inWorkspace(page, "plan");
    if (!workspace) return;
    const now = await load(page, readNow, COMMON);
    if (!now) return;
    const all = await load(page, () => api.get("/api/plans"), COMMON);
    if (!all) return;
    new PlanPage(page, workspace, now, all.plans).show();
  },
};

class PlanPage {
  private readonly page: Page;
  private readonly workspace: Workspace;
  private readonly now: Now;
  private readonly plans: readonly Plan[];
  constructor(page: Page, workspace: Workspace, now: Now, plans: readonly Plan[]) {
    this.page = page;
    this.workspace = workspace;
    this.now = now;
    this.plans = plans;
  }

  /** The answer about a change got lost. When the plan is another one afterwards, that change most likely did it. */
  private unsure = false;
  /** The plan was ended at once. The app goes on naming it until the time that was paid for is over. */
  private get over(): boolean {
    return this.now.subscription.status === "canceled";
  }
  private readonly here = (said?: string): void => go(`plan/${enc(this.workspace.id)}`, said);
  private readonly nameOf = (id: string): string => this.plans.find((one) => one.id === id)?.name ?? id;
  private get back(): string {
    return `/account/?from=payment#/plan/${enc(this.workspace.id)}`;
  }
  /** The time that is paid for and not over, else undefined. */
  private get paidUntil(): string | undefined {
    const { subscription } = this.now;
    const paid = (subscription.plan?.price_cents ?? 0) > 0 && subscription.plan?.billing_interval !== "one_time" && subscription.status !== "canceled";
    return paid && Date.parse(subscription.current_period_end) > Date.now() ? when(subscription.current_period_end) : undefined;
  }

  show(): void {
    const { subscription, unapplied_payment, paid_not_in_force } = this.now;
    const current = subscription.plan;
    const linked = subscription.provider_subscription_id;
    const mayChange = isAdmin(this.workspace);
    const free = (current?.price_cents ?? 0) === 0;
    if (free && new URLSearchParams(window.location.search).get("from") === "payment")
      say(
        "If you have paid, the plan changes when the payment company tells this app. That can take a few minutes: then load this page again. Do not pay a second time.",
      );

    const until = this.paidUntil;
    const state = free
      ? "It costs nothing."
      : this.over
        ? "It was canceled and has ended. It is not charged again."
        : subscription.status === "past_due"
          ? `The last payment did not work. ${subscription.grace_ends_at ? `The plan stays until ${when(subscription.grace_ends_at)}. ` : ""}Pay the open bill or change the card to keep it.`
          : subscription.cancel_at_period_end
            ? `It is canceled. It works until ${until ?? "the end of the time you paid for"} and is not charged again.`
            : linked
              ? until
                ? `It is charged again on ${until}, until you cancel it.`
                : "The next payment is on its way. It is charged again and again until you cancel it."
              : until
                ? `It is paid until ${until}. It ends then by itself and is not charged again.`
                : "It was paid once and is not charged again.";
    // What a running subscription costs is what was agreed at its start, and the app's API does not say that.
    const costs = current && !free && !linked ? price(current) : undefined;
    this.page.add(h("h2", {}, "The plan now"), h("p", {}, bold(named(current?.name ?? subscription.plan_id)), costs ? `, ${costs}. ` : ". ", state));
    if (unapplied_payment)
      this.page.add(
        h(
          "p",
          { class: "problem" },
          `A payment came in on ${when(unapplied_payment.occurred_at)} that changed no plan. Tell the people who run this app; do not pay again.`,
        ),
      );
    if (!mayChange) this.page.add(text("Only an owner or an admin of this workspace can change or cancel the plan."));
    else if (linked && !this.over)
      this.page.add(
        h(
          "div",
          { class: "row" },
          subscription.cancel_at_period_end
            ? planSettings.subscriptions === true && button("Keep the plan", () => this.keep(linked), "main")
            : button("Cancel the plan", () => this.cancel(subscription.plan_id, linked, subscription.status === "past_due" ? undefined : until)),
          ...(planSettings.subscriptions ? [button("Card and bills", () => this.cardAndBills())] : []),
        ),
      );

    if (paid_not_in_force?.length)
      this.page.add(
        h("h2", {}, "Also paid for"),
        text("These plans are paid for until the day below, and another one is used. A plan that you gave up stays in this list until then too."),
        h(
          "ul",
          { class: "cards" },
          ...paid_not_in_force.map((one) => {
            const [name, end, id] = [this.nameOf(one.plan_id), when(one.paid_through), one.provider_subscription_id];
            const stop = id !== null && mayChange && button("Cancel", () => this.cancel(one.plan_id, id, end));
            if (stop) stop.setAttribute("aria-label", `Cancel ${name}`);
            return h("li", {}, h("div", {}, bold(named(name)), h("p", { class: "hint" }, `Paid until ${end}`)), stop);
          }),
        ),
      );

    if (mayChange && (!linked || this.over) && planSettings.subscriptions)
      this.page.add(
        h("h2", {}, "A payment that is not finished"),
        text("Did somebody open a payment page, and nobody wants to pay there? Close it, so that nobody can."),
        h(
          "div",
          { class: "row" },
          button("Close a payment page", () =>
            this.closePaymentPage("If somebody opened a payment page for this workspace, this closes it. Then nobody can pay on it any more."),
          ),
        ),
      );

    this.page.add(h("h2", {}, "All plans"));
    if (this.plans.length === 0) return this.page.add(text("There are no plans to choose from."));
    this.page.add(
      h(
        "ul",
        { class: "cards" },
        ...this.plans.map((one) => {
          const [is, act] = one.id === subscription.plan_id && !this.over ? ["This is the plan now."] : mayChange ? this.way(one) : [];
          return h(
            "li",
            {},
            h(
              "div",
              {},
              bold(named(one.name)),
              h("p", {}, price(one) ?? "Costs money"),
              features(one) !== "" && h("p", { class: "hint" }, features(one)),
              is !== undefined && h("p", { class: "hint" }, is),
            ),
            act,
          );
        }),
      ),
    );
  }

  /** How this workspace gets a plan: a button, or why there is none. */
  private way(to: Plan): [string | undefined, HTMLElement?] {
    const { subscription } = this.now;
    const choosing = (act: () => void): [undefined, HTMLElement] => {
      const element = button("Choose", act);
      element.setAttribute("aria-label", `Choose ${to.name}`);
      return [undefined, element];
    };
    if (this.workspace.suspended) return [COMMON.WORKSPACE_SUSPENDED];
    if (to.price_cents === 0) return choosing(() => this.change(to));
    if (subscription.provider_subscription_id && !this.over) return ["To change to this plan, cancel the one you have. When it is over, choose this one."];
    const from = subscription.plan;
    const until = this.paidUntil;
    if (until && from && !subscription.cancel_at_period_end && from.billing_interval === to.billing_interval && to.price_cents <= from.price_cents)
      return choosing(() => this.change(to));
    if (price(to) === undefined) return ["It cannot be bought here: this page does not know the currency."];
    const goesOn = from?.billing_interval === "one_time" && from.price_cents > 0 && !this.over;
    if (planSettings.subscriptions && to.billing_interval !== "one_time" && goesOn)
      return ["The plan you have was paid once and goes on. To choose this one, give it up first: choose the free plan."];
    if (planSettings.subscriptions && to.billing_interval !== "one_time")
      return until ? [`You can choose this when the plan you have is over, on ${until}.`] : choosing(() => this.start(to));
    const once = payOnce;
    if (once)
      return choosing(async () => {
        if (!(await once(to)) && this.page.shown()) say("The payment did not start. Nothing was changed.");
      });
    return ["It cannot be bought on this page. Ask the people who run this app."];
  }

  /**
   * Whether the plan is still the one this page shows. Another person or another tab can have changed it, and then what the
   * page said would happen is not what happens. If it is not, the page is shown again and nothing is done.
   */
  private async asShown(): Promise<string | undefined | true> {
    const answer = await ask(readNow());
    if (!this.page.shown()) return undefined;
    if (!answer.ok) return refusal(answer, { ...WORDS, NO_ANSWER: "No answer came. Nothing was changed. Check your connection, then try again." });
    const facts = ({ subscription: s, paid_not_in_force }: Now) =>
      JSON.stringify([s.plan_id, s.status, s.current_period_end, s.cancel_at_period_end, s.provider_subscription_id, s.plan?.price_cents, paid_not_in_force]);
    if (facts(answer.data) === facts(this.now)) return true;
    this.here(
      this.unsure
        ? "The plan is not as it was before: your first try most likely worked. Here is how it is now."
        : "The plan was changed meanwhile, so nothing was done. Here is how it is now.",
    );
    return undefined;
  }

  private change(to: Plan): void {
    const { subscription } = this.now;
    const until = this.paidUntil;
    const old = subscription.plan?.name ?? subscription.plan_id;
    const paid = (subscription.plan?.price_cents ?? 0) > 0;
    const about: (Node | string)[] = [
      line("The plan of ", bold(named(this.workspace.name)), " changes from ", bold(named(old)), " to ", bold(named(to.name)), " at once."),
    ];
    if (to.price_cents > 0) about.push(`You pay nothing for this. The new plan works until ${until}, and you get no money back for the difference.`);
    else if (paid)
      about.push(
        `${until ? `What is left of ${old}, until ${until}, is given up. ` : `${old} is given up. `}You get no money back.${subscription.provider_subscription_id ? " It is not charged again." : ""}`,
      );
    if (to.price_cents === 0) {
      const names = (this.now.paid_not_in_force ?? []).map((one) => this.nameOf(one.plan_id));
      about.push(`Every other plan this workspace pays for ends too${names.length > 0 ? `: ${names.join(", ")}` : ", if there is one"}.`);
    }
    sure(
      this.page,
      about,
      `Change to ${to.name}`,
      async () => {
        const same = await this.asShown();
        if (same !== true) return same;
        const answer = await ask(api.post("/api/subscriptions/change", { body: { planId: to.id } }));
        if (!this.page.shown()) return undefined;
        if (answer.ok) return this.here(`The plan is ${answer.data.subscription.plan?.name ?? answer.data.subscription.plan_id} now.`);
        this.unsure ||= uncertain(answer);
        if (lost(answer)) return this.here("No clear answer came, so the plan may be changed or not. This is how it is now; look again in a minute.");
        return this.stuck(answer.error.code) ? undefined : refusal(answer, WORDS);
      },
      () => this.here(),
    );
  }

  private start(to: Plan): void {
    sure(
      this.page,
      [
        line("You start the plan ", bold(named(to.name)), " for ", bold(named(this.workspace.name)), `: ${price(to)}, again and again until you cancel it.`),
        "The button opens the page of the payment company. It shows the price again, and nothing is charged before you pay there.",
      ],
      "Go to the payment page",
      async () => {
        const answer = await ask(api.post("/api/subscriptions/start", { body: { planId: to.id, returnPath: this.back } }));
        if (!this.page.shown()) return undefined;
        if (lost(answer)) return "No clear answer came. Nothing was charged. You can safely try again: that opens the same payment page.";
        if (!answer.ok && this.stuck(answer.error.code)) return undefined;
        if (!answer.ok && answer.error.code === "NOT_FOUND") return "This app does not sell plans like this now. Nothing was charged.";
        return leaveFor(answer);
      },
      () => this.here(),
      "main",
    );
  }

  /** Refusals the person can do something about here. Answers true when it shows what. */
  private stuck(code: string): boolean {
    if (code === "START_PENDING") {
      this.closePaymentPage(
        "Somebody in this workspace opened a payment page for a plan less than an hour ago, so nothing was changed.",
        "Finish the payment there. Or close that page here: then nobody can pay on it any more, and you can choose again.",
      );
      return true;
    }
    if (code === "ALREADY_SUBSCRIBED") {
      this.page.instead(
        text(
          "This workspace has a plan at the payment company already, but no payment for it has arrived here. So no second one was started, and nothing was charged by this.",
        ),
        text("If you paid just now, wait a few minutes. If the payment did not work, pay the open bill or change the card."),
        h(
          "div",
          { class: "row" },
          button("Card and bills", () => this.cardAndBills(), "main"),
          button("Cancel that plan", () => this.cancel(undefined, undefined, undefined)),
          button("Go back, change nothing", () => this.here()),
        ),
      );
      return true;
    }
    return false;
  }

  private closePaymentPage(...about: string[]): void {
    sure(
      this.page,
      about,
      "Close that payment page",
      async () => {
        const answer = await ask(api.post("/api/subscriptions/start/close"));
        if (!this.page.shown()) return undefined;
        if (answer.ok) return this.here("No payment page is open any more. If somebody paid on it before, the plan changes in a few minutes.");
        if (answer.error.code === "ALREADY_SUBSCRIBED")
          return this.here("The payment was made before the page was closed, so the plan has started. It can take a minute until you see it here.");
        return refusal(answer, {
          ...WORDS,
          GATEWAY_ERROR: "It is not certain that the page is closed, so it may still take a payment. You can safely try again.",
          NO_ANSWER: "No clear answer came, so the page may still take a payment. You can safely try again.",
        });
      },
      () => this.here(),
    );
  }

  private async cardAndBills(): Promise<void> {
    const answer = await ask(api.post("/api/subscriptions/portal", { body: { returnPath: `/account/#/plan/${enc(this.workspace.id)}` } }));
    if (!this.page.shown()) return;
    const wrong = lost(answer) ? "No clear answer came. Nothing was changed. Try again." : leaveFor(answer);
    if (wrong) say(wrong);
  }

  /** `until`: the end of the time that is paid for; without it there is nothing to wait for. */
  private cancel(planId: string | undefined, subscriptionId: string | undefined, until: string | undefined): void {
    const name = planId === undefined ? undefined : this.nameOf(planId);
    // One of the plans under "Also paid for". Another one is used, and canceling this one does not change that.
    const spare = subscriptionId !== undefined && subscriptionId !== this.now.subscription.provider_subscription_id;
    const end = choice(
      "When does it end?",
      [
        ...(until
          ? [
              {
                value: "later" as const,
                label: `On ${until}`,
                about: spare ? "It is paid until then." : "It is paid until then, and you can use it until then.",
              },
            ]
          : []),
        { value: "now" as const, label: "At once", about: until ? "The time you paid for is given up. You get no money back." : "You get no money back." },
      ],
      until ? "later" : "now",
    );
    const first = h(
      "p",
      {},
      "This cancels ",
      name === undefined ? "the plan at the payment company" : h("span", {}, "the plan ", bold(named(name))),
      " of ",
      bold(named(this.workspace.name)),
      ".",
    );
    this.page.instead(
      first,
      text(
        spare
          ? "It is not charged again. The workspace uses another plan now, and that one stays."
          : "It is not charged again. When it ends, the workspace goes to the free plan, or to another plan that is paid for.",
      ),
      withChoices(
        form(
          [],
          "Cancel the plan",
          async () => {
            const same = await this.asShown();
            if (same !== true) return same;
            const immediately = end.value() === "now";
            const answer = await ask(api.post("/api/subscriptions/cancel", { body: { immediately, ...(subscriptionId ? { subscriptionId } : {}) } }));
            if (!this.page.shown()) return undefined;
            if (answer.ok) {
              const more = answer.data.other_subscription_goes_on ? " Another plan of this workspace goes on and is charged: see below." : "";
              if (!answer.data.success) return this.here(`There was nothing to cancel.${more}`);
              if (spare || planId === undefined) return this.here(`That plan is canceled and is not charged again.${more}`);
              return this.here(
                `${immediately || !until ? "The plan is canceled and has ended." : `The plan is canceled. It works until ${until} and is not charged again.`}${more}`,
              );
            }
            if (this.stuck(answer.error.code)) return undefined;
            this.unsure ||= uncertain(answer);
            return refusal(answer, { ...WORDS, NO_ANSWER: "No clear answer came, so the plan may be canceled or go on. You can safely try again." });
          },
          "danger",
        ),
        end.box,
      ),
      button("Go back, change nothing", () => this.here()),
    );
    say("");
  }

  private keep(subscriptionId: string): void {
    const { subscription } = this.now;
    sure(
      this.page,
      [
        line("The plan ", bold(named(this.nameOf(subscription.plan_id))), " of ", bold(named(this.workspace.name)), " does not end."),
        `Nothing is charged now. It is charged again on ${when(subscription.current_period_end)}, and so on until you cancel it.`,
      ],
      "Keep the plan",
      async () => {
        const same = await this.asShown();
        if (same !== true) return same;
        const answer = await ask(api.post("/api/subscriptions/resume", { body: { subscriptionId } }));
        if (!this.page.shown()) return undefined;
        if (answer.ok) return this.here("The plan goes on.");
        this.unsure ||= uncertain(answer);
        return refusal(answer, { ...WORDS, NO_ANSWER: "No clear answer came, so the plan may go on or still end. You can safely try again." });
      },
      () => this.here(),
      "main",
    );
  }
}
