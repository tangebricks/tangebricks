import { isDelegable, listWorkspaceContacts, systemScope } from "@tangebricks/sdk";
import type { D1Like, PermissionResolver, TransactionalEmailSender, WorkspaceContact } from "@tangebricks/sdk";
import type { PlanAuditRecorder, PlanCreditsConfig } from "./credits.ts";
import { dropExpiredPendingEvents } from "./pending-events.ts";
import type { ProviderLinkRow } from "./past-due.ts";
import { PLAN_PERMISSIONS } from "./permissions.ts";
import { PlanService } from "./plans.ts";
import { unappliedPayment } from "./subscription-webhook.ts";

/**
 * Story 14.11 (beta): the emails about an unpaid renewal (docs/billing-past-due.md). One email per step, person and
 * unpaid period: each is claimed in the database, then sent, then recorded. A claim whose send was cut off, or whose
 * outcome is unknown, is never sent again; a send the provider clearly refused is retried.
 */
export type DunningStep = "payment_failed" | "reminder" | "final_notice" | "plan_ended";

const DAY_MS = 86_400_000;
/** Links handled per run, people written to per workspace, sends per run, tries per email, and the wait between tries. */
const LINKS_PER_RUN = 10;
const RECIPIENTS = 20;
const SENDS_PER_RUN = 30;
const MAX_ATTEMPTS = 5;
const RETRY_MS = 15 * 60_000;
/** A "plan ended" email this late (the schedule was off) is not sent any more. */
const ENDED_NOTICE_MS = 3 * DAY_MS;

export interface DunningOptions {
  /** The setting of that name. False: the sweep does nothing. */
  dunningEmails?: boolean;
  mailer?: TransactionalEmailSender;
  /** rbac-policy's resolver factory: who holds the billing permission through a custom role. Without it, the default roles do. */
  permissions?: (db: D1Like) => PermissionResolver;
  auditRecorder?: PlanAuditRecorder;
  defaultTier?: string;
  /** The app's public address, shown in the email. */
  publicOrigin?: string;
}

export interface DunningContext {
  controller?: { scheduledTime?: number; cron?: string };
  env: { DB: D1Like; [key: string]: unknown };
  options?: DunningOptions;
}

export interface DunningResult {
  scanned: number;
  sent: number;
  failed: number;
  /** Sends whose outcome is not known: not tried again. */
  unknown: number;
}

/** The step due at `nowMs` for a past-due plan, and when to look again (the next step, or the end of access). Pure. */
export function dueStep(paidThrough: string, graceEndsAt: string, nowMs: number): { step: DunningStep; nextAt: number } {
  const start = Date.parse(paidThrough);
  const end = Date.parse(graceEndsAt);
  const steps: Array<{ step: DunningStep; at: number }> = [{ step: "payment_failed", at: Number.NEGATIVE_INFINITY }];
  if (end > start) steps.push({ step: "reminder", at: start + (end - start) / 2 });
  if (end - start >= 3 * DAY_MS) steps.push({ step: "final_notice", at: end - DAY_MS });
  const due = steps.filter((s) => s.at <= nowMs);
  return { step: due[due.length - 1]!.step, nextAt: steps[due.length]?.at ?? Math.max(end, start) };
}

export async function runDunningSweep(context: DunningContext): Promise<DunningResult> {
  const result: DunningResult = { scanned: 0, sent: 0, failed: 0, unknown: 0 };
  const settings = context.options ?? {};
  if (settings.dunningEmails === false) return result;
  const db = context.env.DB;
  const nowMs = context.controller?.scheduledTime ?? Date.now();
  await dropExpiredPendingEvents(db, nowMs);
  const due = (
    await systemScope(db, "the dunning schedule finds the unpaid plans that are due, in every workspace")
      // tenant-lint: allow the platform schedule finds the unpaid plans that are due in every workspace; each read, claim and update is then scoped to that row's own workspace
      .raw("SELECT provider_subscription_id, workspace_id FROM sub_provider_links WHERE dunning_next_at <= ? ORDER BY dunning_next_at LIMIT ?", [
        new Date(nowMs).toISOString(),
        LINKS_PER_RUN,
      ])
      .all<Pick<ProviderLinkRow, "provider_subscription_id" | "workspace_id">>()
  ).results;
  for (const row of due) {
    result.scanned += 1;
    try {
      await handleLink(context, row.workspace_id, row.provider_subscription_id, nowMs, result);
    } catch (error) {
      // Left due, but behind the others, so one broken row cannot hold up the rest.
      console.error(JSON.stringify({ brick: "subscription-plans", event: "dunning_error", message: error instanceof Error ? error.message : String(error) }));
      await db
        .prepare("UPDATE sub_provider_links SET dunning_next_at = ? WHERE provider_subscription_id = ? AND workspace_id = ? AND dunning_next_at <= ?")
        .bind(new Date(nowMs + RETRY_MS).toISOString(), row.provider_subscription_id, row.workspace_id, new Date(nowMs).toISOString())
        .run();
    }
  }
  return result;
}

async function handleLink(context: DunningContext, workspaceId: string, subscriptionId: string, nowMs: number, result: DunningResult): Promise<void> {
  const db = context.env.DB;
  const options = context.options ?? {};
  const config: PlanCreditsConfig = options.auditRecorder ? { auditRecorder: options.auditRecorder } : {};
  // This read ends the plan when its access is over, and marks the link for the "plan ended" email.
  const sub = await new PlanService(db, options.defaultTier, config, () => nowMs).getSubscription(workspaceId);
  const link = await db
    .prepare("SELECT * FROM sub_provider_links WHERE provider_subscription_id = ? AND workspace_id = ?")
    .bind(subscriptionId, workspaceId)
    .first<ProviderLinkRow>();
  if (!link || link.dunning_next_at === null || link.paid_through === null) return;

  let step: DunningStep | null = null;
  let nextAt: number | null = null;
  if (link.lapsed_period === link.paid_through) {
    if ((sub.plan?.price_cents ?? 0) <= 0 && nowMs - Date.parse(link.dunning_next_at) <= ENDED_NOTICE_MS) step = "plan_ended";
  } else if (sub.status === "past_due" && sub.provider_subscription_id === subscriptionId && !sub.cancel_at_period_end && sub.grace_ends_at) {
    ({ step, nextAt } = dueStep(link.paid_through, sub.grace_ends_at, nowMs));
  }

  // Someone whose payment was taken and could not be applied is never told to pay again.
  if (step && !(await unappliedPayment(db, workspaceId))) {
    const outcome = await sendStep(context, link, step, sub.plan?.name ?? link.plan_id, sub.grace_ends_at ?? null, nowMs, result);
    if (outcome === "again") nextAt = Math.min(nextAt ?? Number.POSITIVE_INFINITY, nowMs + RETRY_MS);
    if (outcome === "stopped") return; // still due: the next run goes on where this one stopped
  }
  await db
    .prepare("UPDATE sub_provider_links SET dunning_next_at = ? WHERE provider_subscription_id = ? AND workspace_id = ? AND revision = ?")
    .bind(nextAt === null ? null : new Date(nextAt).toISOString(), subscriptionId, workspaceId, link.revision)
    .run();
}

/** Sends one step to everyone who may manage billing. "again": a send was refused and may be retried; "stopped": this run sent enough. */
async function sendStep(
  context: DunningContext,
  link: ProviderLinkRow,
  step: DunningStep,
  planName: string,
  graceEndsAt: string | null,
  nowMs: number,
  result: DunningResult,
): Promise<"done" | "again" | "stopped"> {
  const db = context.env.DB;
  const mailer = context.options?.mailer;
  const log = (event: string) => console.warn(JSON.stringify({ brick: "subscription-plans", event, workspaceId: link.workspace_id, step }));
  if (!mailer) {
    log("dunning_email_not_configured");
    return "done";
  }
  const recipients = await billingContacts(db, link.workspace_id, context.options?.permissions);
  if (recipients.length === 0) log("dunning_no_recipients");
  let again = false;
  for (const person of recipients) {
    if (result.sent + result.failed + result.unknown >= SENDS_PER_RUN) return "stopped";
    const attempt = await claim(db, link, step, person.userId, nowMs);
    if (attempt === null) continue;
    let status: "sent" | "failed" | "unknown";
    try {
      const { subject, text } = emailText(step, planName, graceEndsAt, context.options?.publicOrigin);
      const sent = await mailer.send(context.env, { to: person.email, subject, text, kind: `billing-${step.replace("_", "-")}`, userId: person.userId });
      if (sent.status === "sent" || sent.status === "stored") status = "sent";
      else status = sent.error.endsWith("UNKNOWN_OUTCOME") ? "unknown" : "failed";
      if (sent.status === "not-configured") log("dunning_email_not_configured");
    } catch {
      status = "unknown";
    }
    result[status] += 1;
    if (status === "failed" && attempt < MAX_ATTEMPTS) again = true;
    await db
      .prepare(
        "UPDATE sub_dunning_emails SET status = ? WHERE workspace_id = ? AND provider_subscription_id = ? AND unpaid_from = ? AND step = ? AND user_id = ? AND status = 'claimed' AND attempts = ?",
      )
      .bind(status, link.workspace_id, link.provider_subscription_id, link.paid_through, step, person.userId, attempt)
      .run();
  }
  return again ? "again" : "done";
}

/** Takes this email for this run: its attempt number, or null when it is taken, sent, or no longer true (the plan was paid meanwhile). */
async function claim(db: D1Like, link: ProviderLinkRow, step: DunningStep, userId: string, nowMs: number): Promise<number | null> {
  const key = [link.workspace_id, link.provider_subscription_id, link.paid_through, step, userId];
  const now = new Date(nowMs).toISOString();
  const still =
    step === "plan_ended"
      ? "EXISTS (SELECT 1 FROM sub_provider_links WHERE provider_subscription_id = ? AND workspace_id = ? AND paid_through = ? AND lapsed_period = paid_through)"
      : "EXISTS (SELECT 1 FROM sub_provider_links l JOIN sub_subscriptions s ON s.workspace_id = l.workspace_id AND s.provider_subscription_id = l.provider_subscription_id " +
        "WHERE l.provider_subscription_id = ? AND l.workspace_id = ? AND l.paid_through = ? AND s.status = 'past_due' AND s.cancel_at_period_end = 0)";
  const stillBinds = [link.provider_subscription_id, link.workspace_id, link.paid_through];
  const first = await db
    .prepare(
      "INSERT INTO sub_dunning_emails (workspace_id, provider_subscription_id, unpaid_from, step, user_id, status, attempts, claimed_at) " +
        `SELECT ?, ?, ?, ?, ?, 'claimed', 1, ? WHERE ${still} ON CONFLICT DO NOTHING`,
    )
    .bind(...key, now, ...stillBinds)
    .run();
  if (first.meta.changes > 0) return 1;
  const again = await db
    .prepare(
      "UPDATE sub_dunning_emails SET status = 'claimed', attempts = attempts + 1, claimed_at = ? " +
        `WHERE workspace_id = ? AND provider_subscription_id = ? AND unpaid_from = ? AND step = ? AND user_id = ? AND status = 'failed' AND attempts < ? AND ${still} RETURNING attempts`,
    )
    .bind(now, ...key, MAX_ATTEMPTS, ...stillBinds)
    .first<{ attempts: number }>();
  return again?.attempts ?? null;
}

/** The members who may change the subscription, by role or through a custom role. */
async function billingContacts(db: D1Like, workspaceId: string, permissions: DunningOptions["permissions"]): Promise<WorkspaceContact[]> {
  const defaultRoles: readonly string[] = PLAN_PERMISSIONS.permissions["subscriptions.change"].defaultRoles;
  const resolver = permissions?.(db);
  const chosen: WorkspaceContact[] = [];
  for (const person of await listWorkspaceContacts(db, workspaceId)) {
    const holds = resolver
      ? await resolver({
          ctx: { userId: person.userId, workspaceId, role: person.role },
          brick: PLAN_PERMISSIONS.brick,
          permission: "subscriptions.change",
          qualified: `${PLAN_PERMISSIONS.brick}/subscriptions.change`,
          resource: "subscriptions",
          action: "change",
          defaultRoles,
          delegable: isDelegable({ defaultRoles }),
        })
      : defaultRoles.includes(person.role);
    if (holds) chosen.push(person);
    if (chosen.length === RECIPIENTS) break;
  }
  return chosen;
}

const emailText = (step: DunningStep, planName: string, graceEndsAt: string | null, publicOrigin?: string): { subject: string; text: string } => {
  const plan = planName.replace(/[\r\n]+/g, " ").slice(0, 64);
  const until = graceEndsAt ? `${graceEndsAt.slice(0, 16).replace("T", " ")} UTC` : "";
  const where = publicOrigin ? `Open ${publicOrigin} to check your billing details.` : "Open the app to check your billing details.";
  const why = "You get this email because you can manage billing for this workspace.";
  const [subject, body] = {
    payment_failed: [
      `Payment for your ${plan} plan failed`,
      `The payment to renew your workspace's ${plan} plan did not go through. The plan keeps working until ${until}.`,
    ],
    reminder: [
      `Your ${plan} plan is still unpaid`,
      `The payment to renew your workspace's ${plan} plan has still not gone through. The plan keeps working until ${until}.`,
    ],
    final_notice: [`Your ${plan} plan ends soon`, `Your workspace's ${plan} plan is unpaid and ends at ${until}.`],
    plan_ended: [
      "Your paid plan has ended",
      "Your workspace's paid plan has ended because its renewal was not paid. The workspace is now on the default plan.",
    ],
  }[step] as [string, string];
  return { subject, text: `${body}\n\n${where}\n\n${why}\n` };
};
