import { isDelegable, listWorkspaceContacts, systemScope } from "@tangebricks/sdk";
import type { D1Like, PermissionResolver, TransactionalEmailSender, WorkspaceContact } from "@tangebricks/sdk";
import type { PlanAuditRecorder, PlanCreditsConfig } from "./credits.ts";
import { dropExpiredPendingEvents } from "./pending-events.ts";
import { PLAN_PERMISSIONS } from "./permissions.ts";
import { isUnpaid } from "./plan-state.ts";
import type { ProviderLinkRow } from "./plan-state.ts";
import { PlanService } from "./plans.ts";
import { sendOutcome } from "./send-outcome.ts";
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
/** A run starts no further workspace, and asks about no further member, past this many statements: D1 allows a Worker 1,000 per run. */
const STATEMENTS_PER_RUN = 350;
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
  const { db, statements } = counted(context.env.DB);
  context = { ...context, env: { ...context.env, DB: db } };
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
    if (statements() >= STATEMENTS_PER_RUN) break; // still due: the next run takes it
    result.scanned += 1;
    // Behind the others before the work starts: D1 may refuse every query after some point of it (50 a run on the Free plan),
    // also the one below, and a workspace with that many members would hold up the rest for good.
    await db
      .prepare("UPDATE sub_provider_links SET dunning_next_at = ? WHERE provider_subscription_id = ? AND workspace_id = ? AND dunning_next_at <= ?")
      .bind(new Date(nowMs + RETRY_MS).toISOString(), row.provider_subscription_id, row.workspace_id, new Date(nowMs).toISOString())
      .run();
    try {
      await handleLink(context, row.workspace_id, row.provider_subscription_id, nowMs, result, statements);
    } catch (error) {
      // Tried again later (above), so one broken row cannot hold up the rest.
      console.error(JSON.stringify({ brick: "subscription-plans", event: "dunning_error", message: error instanceof Error ? error.message : String(error) }));
    }
  }
  return result;
}

/** The database, and how many statements were prepared on it. */
function counted(db: D1Like): { db: D1Like; statements: () => number } {
  let n = 0;
  const counting: D1Like = {
    prepare: (sql) => {
      n += 1;
      return db.prepare(sql);
    },
    batch: (list) => db.batch(list),
    exec: (sql) => db.exec(sql),
  };
  return { db: counting, statements: () => n };
}

async function handleLink(
  context: DunningContext,
  workspaceId: string,
  subscriptionId: string,
  nowMs: number,
  result: DunningResult,
  statements: () => number,
): Promise<void> {
  const db = context.env.DB;
  const options = context.options ?? {};
  const config: PlanCreditsConfig = options.auditRecorder ? { auditRecorder: options.auditRecorder } : {};
  // This read ends the plan when its access is over.
  const sub = await new PlanService(db, options.defaultTier, config, () => nowMs).getSubscription(workspaceId);
  const link = await db
    .prepare("SELECT * FROM sub_provider_links WHERE provider_subscription_id = ? AND workspace_id = ?")
    .bind(subscriptionId, workspaceId)
    .first<ProviderLinkRow>();
  if (!link || link.dunning_next_at === null || link.paid_through === null || link.access_ends_at === null) return;

  let step: DunningStep | null = null;
  let nextAt: number | null = null;
  const accessEnds = Date.parse(link.access_ends_at);
  const covered = await paidUntil(db, workspaceId, nowMs);
  if (!isUnpaid(link)) {
    // Paid, canceled or stopped here meanwhile: nothing to say.
  } else if (covered !== null) {
    // Nobody is asked for money while a subscription of the workspace is paid for. Look again when that ends.
    if (covered < accessEnds) nextAt = covered;
  } else if (accessEnds <= nowMs) {
    if ((sub.plan?.price_cents ?? 0) <= 0 && nowMs - accessEnds <= ENDED_NOTICE_MS && (await endedLast(db, link))) step = "plan_ended";
  } else if (sub.provider_subscription_id === subscriptionId && sub.status === "past_due") {
    ({ step, nextAt } = dueStep(link.paid_through, link.access_ends_at, nowMs));
  } else {
    // Another plan is in force: a plan paid once, or a linked one inside its own grace period.
    const other = Math.max(Date.parse(sub.current_period_end), Date.parse(sub.grace_ends_at ?? sub.current_period_end));
    nextAt = other < accessEnds ? other : accessEnds;
  }

  // Someone whose payment was taken and could not be applied is never told to pay again.
  if (step && !(await unappliedPayment(db, workspaceId, nowMs, subscriptionId))) {
    const outcome = await sendStep(context, link, step, sub.plan?.name ?? link.plan_id, link.access_ends_at, nowMs, result, statements);
    if (outcome === "again") nextAt = Math.min(nextAt ?? Number.POSITIVE_INFINITY, nowMs + RETRY_MS);
    if (outcome === "stopped") nextAt = nowMs; // still due: the next run goes on where this one stopped
  }
  await db
    .prepare("UPDATE sub_provider_links SET dunning_next_at = ? WHERE provider_subscription_id = ? AND workspace_id = ? AND revision = ?")
    .bind(nextAt === null ? null : new Date(nextAt).toISOString(), subscriptionId, workspaceId, link.revision)
    .run();
}

/** The latest end of a period that some subscription of the workspace is paid for now, or null. */
async function paidUntil(db: D1Like, workspaceId: string, nowMs: number): Promise<number | null> {
  const row = await db
    .prepare("SELECT MAX(paid_through) AS until FROM sub_provider_links WHERE workspace_id = ? AND paid_through > ?")
    .bind(workspaceId, new Date(nowMs).toISOString())
    .first<{ until: string | null }>();
  return row?.until ? Date.parse(row.until) : null;
}

/** Of several linked plans that ended, only the last one is written about: the workspace lost its plan once. */
async function endedLast(db: D1Like, link: ProviderLinkRow): Promise<boolean> {
  const last = await db
    .prepare(
      "SELECT provider_subscription_id FROM sub_provider_links WHERE workspace_id = ? AND access_ends_at IS NOT NULL ORDER BY access_ends_at DESC, provider_subscription_id LIMIT 1",
    )
    .bind(link.workspace_id)
    .first<{ provider_subscription_id: string }>();
  return last?.provider_subscription_id === link.provider_subscription_id;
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
  statements: () => number,
): Promise<"done" | "again" | "stopped"> {
  const db = context.env.DB;
  const mailer = context.options?.mailer;
  const log = (event: string) => console.warn(JSON.stringify({ brick: "subscription-plans", event, workspaceId: link.workspace_id, step }));
  if (!mailer) {
    log("dunning_email_not_configured");
    return "done";
  }
  const recipients = await billingContacts(db, link.workspace_id, context.options?.permissions, statements);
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
      status = sendOutcome(sent);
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
    "EXISTS (SELECT 1 FROM sub_provider_links WHERE provider_subscription_id = ? AND workspace_id = ? AND revision = ?) " +
    "AND NOT EXISTS (SELECT 1 FROM sub_provider_links WHERE workspace_id = ? AND paid_through > ?) AND " +
    (step === "plan_ended"
      ? "NOT EXISTS (SELECT 1 FROM sub_subscriptions s JOIN sub_plans p ON p.id = s.plan_id WHERE s.workspace_id = ? AND ? IS NOT NULL AND p.price_cents > 0)"
      : "EXISTS (SELECT 1 FROM sub_subscriptions WHERE workspace_id = ? AND provider_subscription_id = ? AND status = 'past_due')");
  const stillBinds = [
    link.provider_subscription_id,
    link.workspace_id,
    link.revision,
    link.workspace_id,
    now,
    link.workspace_id,
    link.provider_subscription_id,
  ];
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
async function billingContacts(
  db: D1Like,
  workspaceId: string,
  permissions: DunningOptions["permissions"],
  statements: () => number,
): Promise<WorkspaceContact[]> {
  const defaultRoles: readonly string[] = PLAN_PERMISSIONS.permissions["subscriptions.change"].defaultRoles;
  const resolver = permissions?.(db);
  const chosen: WorkspaceContact[] = [];
  const before = statements();
  for (const person of await listWorkspaceContacts(db, workspaceId)) {
    if (resolver && statements() - before >= STATEMENTS_PER_RUN) {
      console.warn(JSON.stringify({ brick: "subscription-plans", event: "dunning_recipients_cut", workspaceId }));
      break;
    }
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
