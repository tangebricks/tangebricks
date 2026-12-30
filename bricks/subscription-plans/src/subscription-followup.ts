import { NotConfiguredError, systemScope } from "@tangebricks/sdk";
import type { D1Like, PaymentGateway } from "@tangebricks/sdk";
import { auditPlanEvent } from "./credits.ts";
import type { CreditPeriod, PlanAuditRecorder, PlanCreditCharger, PlanCreditsConfig } from "./credits.ts";
import { graceDaysOf } from "./past-due.ts";
import type { ApplyOptions } from "./past-due.ts";
import { WEBHOOK_SECRET_NAME } from "./payment-request.ts";
import type { PaymentGatewayResolver } from "./payment-request.ts";
import { askProvider } from "./subscription-check.ts";
import { settleEnded } from "./subscription-start.ts";
import type { StartRow } from "./subscription-start.ts";

/**
 * Story 14.12 (beta, test mode): what happens to a start whose notice never came. A schedule, wired only with
 * `recurringSubscriptions` on, asks the provider about each one whose page has ended, and about a subscription that kept a
 * workspace from being deleted. What stays unknown is listed for the app's owner.
 */
/** Starts, and workspaces with a subscription, asked about per run. */
const PER_RUN = 5;
/** One that cannot be asked is asked again after as long as it has waited, within these bounds. */
const RETRY_MIN_MS = 5 * 60_000;
const RETRY_MAX_MS = 86_400_000;
/** A subscription this old without a payment is shown to the owner: the first payment comes with the page's completion. */
const FIRST_PAYMENT_MS = 60 * 60_000;
/** An ended one is shown this long: Stripe can send an event again for 30 days. */
const ENDED_SHOWN_MS = 30 * 86_400_000;

export interface StartSweepOptions {
  recurringSubscriptions?: boolean;
  gateway?: PaymentGateway;
  gatewayResolver?: PaymentGatewayResolver;
  paymentProvider?: string;
  paymentEnvironment?: string;
  pastDueGraceDays?: number;
  planCredits?: string;
  creditPeriod?: CreditPeriod;
  charger?: PlanCreditCharger;
  auditRecorder?: PlanAuditRecorder;
}

export interface StartSweepResult {
  /** Starts that are settled now, and those the provider could not be asked about. */
  settled: number;
  waiting: number;
  /** Subscriptions that turned out to have ended. */
  ended: number;
}

export async function runSubscriptionStartSweep(context: {
  env: { DB: D1Like; [key: string]: unknown };
  options?: StartSweepOptions;
}): Promise<StartSweepResult> {
  const result: StartSweepResult = { settled: 0, waiting: 0, ended: 0 };
  const settings = context.options ?? {};
  if (settings.recurringSubscriptions !== true) return result;
  const db = context.env.DB;
  const now = new Date().toISOString();
  const starts = (
    await systemScope(db, "the schedule finds the starts whose page has ended without a notice, in every workspace")
      // tenant-lint: allow the platform schedule finds the starts whose page has ended in every workspace; each write is then scoped to that row's own workspace
      .raw("SELECT * FROM sub_subscription_starts WHERE status = 'open' AND check_at <= ? AND expires_at <= ? ORDER BY check_at LIMIT ?", [now, now, PER_RUN])
      .all<StartRow>()
  ).results;
  const asked = (
    await systemScope(db, "the schedule finds the subscriptions a refused deletion asked about, in every workspace")
      // tenant-lint: allow the platform schedule finds the workspaces whose deletion was refused; each read and write is then scoped to that row's own workspace
      .raw("SELECT DISTINCT workspace_id FROM sub_provider_links WHERE check_at <= ? LIMIT ?", [now, PER_RUN])
      .all<{ workspace_id: string }>()
  ).results;
  if (starts.length + asked.length === 0) return result;

  const credits: PlanCreditsConfig = {
    ...(settings.charger ? { charger: settings.charger } : {}),
    ...(settings.planCredits ? { planCredits: settings.planCredits } : {}),
    ...(settings.creditPeriod ? { creditPeriod: settings.creditPeriod } : {}),
    ...(settings.auditRecorder ? { auditRecorder: settings.auditRecorder } : {}),
  };
  const apply: ApplyOptions = { graceDays: graceDaysOf(settings.pastDueGraceDays), credits };
  let gateway: PaymentGateway | undefined;
  try {
    gateway =
      settings.gateway ??
      settings.gatewayResolver?.({
        provider: settings.paymentProvider,
        environment: settings.paymentEnvironment,
        env: context.env,
        notifyUrl: "https://notify-url.invalid/plans/webhook", // only a new order sends it
        webhookSecretName: WEBHOOK_SECRET_NAME,
      });
  } catch (error) {
    if (!(error instanceof NotConfiguredError)) throw error;
  }
  const subscriptions = gateway?.subscriptions;
  if (!subscriptions) console.error(JSON.stringify({ brick: "subscription-plans", event: "subscription_starts_not_checked", reason: "not_configured" }));

  for (const row of starts) {
    try {
      // Without a gateway the schedule closes nothing: a key may only be missing for a while.
      if (subscriptions && (await settleEnded(db, subscriptions, row, apply)) !== "running") {
        result.settled += 1;
        continue;
      }
    } catch {
      console.error(JSON.stringify({ brick: "subscription-plans", event: "subscription_start_not_settled", workspaceId: row.workspace_id }));
    }
    result.waiting += 1;
    const wait = Math.min(Math.max(Date.now() - Date.parse(row.expires_at), RETRY_MIN_MS), RETRY_MAX_MS);
    await db
      .prepare("UPDATE sub_subscription_starts SET check_at = ? WHERE start_id = ? AND workspace_id = ?")
      .bind(new Date(Date.now() + wait).toISOString(), row.start_id, row.workspace_id)
      .run();
  }
  for (const { workspace_id: workspaceId } of asked) {
    // Once for each refusal: the next refused deletion asks again.
    await db.prepare("UPDATE sub_provider_links SET check_at = NULL WHERE workspace_id = ?").bind(workspaceId).run();
    try {
      if (subscriptions) result.ended += (await askProvider(db, subscriptions, workspaceId, apply)).ended.length;
    } catch {
      console.error(JSON.stringify({ brick: "subscription-plans", event: "subscription_not_checked", workspaceId }));
    }
  }
  return result;
}

/**
 * For host code, for the app's owner: settles a start that nobody can confirm, after a look at the provider. An open one no longer
 * blocks anything, and a closed one leaves the list. Only once its page has ended. If its notice comes after all, it is
 * still linked. Audited. False when the workspace has no such start.
 */
export async function closeSubscriptionStart(db: D1Like, workspaceId: string, startId: string, options: { credits: PlanCreditsConfig }): Promise<boolean> {
  const closed = await db
    .prepare(
      "UPDATE sub_subscription_starts SET status = 'closed', closed_reason = 'owner' WHERE start_id = ? AND workspace_id = ? AND expires_at <= ? " +
        "AND (status = 'open' OR (status = 'closed' AND closed_reason IN ('not_known', 'not_asked'))) RETURNING plan_id",
    )
    .bind(startId, workspaceId, new Date().toISOString())
    .first<{ plan_id: string }>();
  if (!closed) return false;
  await auditPlanEvent(
    db,
    options.credits,
    workspaceId,
    "subscription.start_settled",
    closed.plan_id,
    { planId: closed.plan_id, startId },
    `start-settled:${startId}`,
  );
  return true;
}

export interface UnconfirmedStart {
  workspace_id: string;
  start_id: string;
  plan_id: string;
  provider_session_id: string;
  expires_at: string;
  /** "waiting": the provider has not answered yet. Else it was given up: "not_known" or "not_asked" (docs/billing-past-due.md). */
  state: "waiting" | "not_known" | "not_asked";
}

export interface NeverPaid {
  workspace_id: string;
  provider_subscription_id: string;
  plan_id: string;
  linked_at: string;
  /** When it ended at the provider: a customer who paid and got nothing may well have canceled. */
  ended_at: string | null;
}

/** For platform operators: up to 100 starts that may have been paid without this app knowing, and 100 subscriptions no payment was seen of. */
export async function listUnconfirmed(db: D1Like, nowMs: number): Promise<{ unconfirmed_starts: UnconfirmedStart[]; never_paid: NeverPaid[] }> {
  const starts = await systemScope(db, "a platform operator lists the starts that are not confirmed, in every workspace")
    .raw(
      // tenant-lint: allow a platform operator lists the starts that are not confirmed, in every workspace
      "SELECT workspace_id, start_id, plan_id, provider_session_id, expires_at, COALESCE(closed_reason, 'waiting') AS state FROM sub_subscription_starts WHERE provider_session_id IS NOT NULL AND expires_at <= ? AND (status = 'open' OR (status = 'closed' AND closed_reason IN ('not_known', 'not_asked'))) ORDER BY expires_at DESC LIMIT 100",
      [new Date(nowMs).toISOString()],
    )
    .all<UnconfirmedStart>();
  const links = await systemScope(db, "a platform operator lists the subscriptions that were never paid, in every workspace")
    .raw(
      // tenant-lint: allow a platform operator lists the subscriptions that were never paid, in every workspace
      "SELECT workspace_id, provider_subscription_id, plan_id, created_at AS linked_at, canceled_at AS ended_at FROM sub_provider_links WHERE paid_through IS NULL AND created_at <= ? AND (canceled_at IS NULL OR canceled_at > ?) ORDER BY created_at DESC LIMIT 100",
      [new Date(nowMs - FIRST_PAYMENT_MS).toISOString(), new Date(nowMs - ENDED_SHOWN_MS).toISOString()],
    )
    .all<NeverPaid>();
  return { unconfirmed_starts: starts.results, never_paid: links.results };
}
