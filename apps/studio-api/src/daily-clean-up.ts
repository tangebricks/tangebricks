// Story 16.10: once a day, delete what is over. Until now such rows went only when somebody did something: signed in, asked
// for a code, connected Cloudflare. It runs when the operator gives Studio a cron trigger (docs/running-a-studio.md).
//
// Every row here has no effect any more: whoever reads the table already leaves it out. A row whose end somebody may still
// be told about (an expired session, a sign-in at another service) stays a day longer. Not here, because they are kept on
// purpose: audit logs and suspensions.
//
// It deletes in small steps, so that no single statement holds the database. What does not fit in one run goes the next
// day, and running it twice, or at the same time, does nothing more.
import type { D1Like } from "@tangebricks/sdk";
import { ensureStudioD1Schema, type StudioApiEnv } from "./blueprint-do.ts";
import { deleteOldRunData } from "./old-run-data.ts";
import { finishOpenDeletions } from "./organization-deletion.ts";
import { endUnfinishedSignIns } from "./security/cloudflare-sign-in.ts";
import { sweepExpiredPendingDeployTokens } from "./security/token-vault.ts";
import { oldKeysSet, resealStoredValues } from "./root-keys.ts";
import { studioSandboxPlatformFor } from "./studio-sandbox-platform.ts";
import { goneUses, oldDays } from "./usage-limits.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Story 16.9: an invitation to an organization that ended stays this long, so that its people can still be told what became of it. */
const INVITATION_DAYS = 30;
const ROWS_PER_STEP = 500;
const ROUNDS = 20;
/** Organizations whose unfinished Cloudflare connections are ended, and deleted projects that are tried again, in one run. */
const ORGS_PER_RUN = 20;
/** Each one waits for Cloudflare for up to 15 seconds, and a cron run may take 15 minutes. */
const SIGN_INS_PER_RUN = 20;
const PURGES_PER_RUN = 5;
const PURGES_MS = 5 * 60_000;

interface Over {
  table: string;
  where: string;
  binds: unknown[];
}

/** What is over at `nowMs`, by the name it has in the log. */
function whatIsOver(nowMs: number): Record<string, Over> {
  const now = new Date(nowMs).toISOString();
  const yesterday = new Date(nowMs - DAY_MS).toISOString();
  const monthAgo = new Date(nowMs - INVITATION_DAYS * DAY_MS).toISOString();
  // Better Auth's dates are ISO texts. A number would sort before every text, so it is left alone.
  const ended = `typeof("expiresAt") = 'text' AND "expiresAt" < ?`;
  return {
    signUpCodes: { table: "studio_sign_up_codes", where: "expires_at <= ?", binds: [now] },
    signUpList: { table: "studio_sign_up_list", where: "expires_at <= ?", binds: [now] },
    // Answered or withdrawn, or run out. One that was sent again has a new end.
    invitations: {
      table: "studio_org_invites",
      where: "CASE status WHEN 'pending' THEN expires_at ELSE COALESCE(responded_at, expires_at) END < ?",
      binds: [monthAgo],
    },
    usesOfOldDays: { table: "studio_limit_uses", ...oldDays(nowMs) },
    usesOfGoneThings: { table: "studio_limit_uses", ...goneUses(nowMs) },
    // The longest window is a day (packages/sdk/src/rate-limit.ts), so one that began two days ago counts nothing.
    requestCounters: { table: "px_rate_limits", where: "window_start < ?", binds: [Math.floor((nowMs - 2 * DAY_MS) / 1000)] },
    sessions: { table: '"session"', where: ended, binds: [yesterday] },
    verifications: { table: '"verification"', where: ended, binds: [yesterday] },
    signInsElsewhere: { table: "studio_oauth_states", where: "expires_at < ?", binds: [yesterday] },
    cloudflareSignIns: { table: "cloudflare_sign_ins", where: "expires_at < ?", binds: [now] },
    // A claim with changed_since says that what the app runs is not known: that stays true for as long as it takes.
    deployClaims: {
      table: "environment_deploy_claims",
      where: "changed_since IS NULL AND lease_until < ?",
      binds: [yesterday],
    },
    pushMarks: { table: "studio_push_sends", where: "sent_at < ?", binds: [yesterday] },
    pushDevices: { table: "studio_push_subscriptions", where: "expires_at <= ?", binds: [now] },
  };
}

async function deleteSome(db: D1Like, { table, where, binds }: Over): Promise<number> {
  const result = await db
    .prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${where} LIMIT ${ROWS_PER_STEP})`)
    .bind(...binds)
    .run();
  return Number(result.meta?.changes ?? 0);
}

/**
 * Connections to Cloudflare that nobody finished within an hour: the sealed copy of a pasted token goes, and a sign-in is
 * ended at Cloudflare too. One organization that fails does not keep the others waiting.
 */
async function endUnfinishedConnections(env: StudioApiEnv, nowMs: number): Promise<{ ended: number; left: number; failed: boolean }> {
  const db = env.STUDIO_DB;
  const over = "pending_at IS NOT NULL AND ciphertext IS NOT NULL AND (pending_at <= ? OR (status <> 'active' AND auth_kind IS NULL))";
  const cutoff = new Date(nowMs - HOUR_MS).toISOString();
  const count = async () => Number((await db.prepare(`SELECT COUNT(*) AS n FROM deploy_tokens WHERE ${over}`).bind(cutoff).first<{ n: number }>())?.n ?? 0);
  const before = await count();
  if (before === 0) return { ended: 0, left: 0, failed: false };
  // In no fixed order, so that organizations that fail every day do not take all the places.
  const orgs = await db
    .prepare(`SELECT org_id FROM deploy_tokens WHERE ${over} GROUP BY org_id ORDER BY RANDOM() LIMIT ?`)
    .bind(cutoff, ORGS_PER_RUN)
    .all<{ org_id: string }>();
  let failed = false;
  let places = SIGN_INS_PER_RUN;
  let unconfirmed = 0;
  for (const { org_id } of orgs.results ?? []) {
    try {
      await sweepExpiredPendingDeployTokens(db, org_id, nowMs);
      if (places <= 0) continue;
      const signIns = await endUnfinishedSignIns(env, org_id, nowMs, places);
      places -= signIns.ended;
      unconfirmed += signIns.unconfirmed;
    } catch (error) {
      failed = true;
      console.error("daily clean-up could not end a connection to Cloudflare:", error instanceof Error ? error.message : "unknown error");
    }
  }
  if (unconfirmed > 0) {
    // Studio has no copy of their tokens any more, so nothing tries again: somebody has to know.
    failed = true;
    console.error("daily clean-up: Cloudflare did not confirm the end of unfinished sign-ins:", unconfirmed);
  }
  const left = await count();
  return { ended: Math.max(0, before - left), left, failed };
}

export interface CleanUpReport {
  /** How many rows went, by kind. Only kinds that had some. */
  deleted: Record<string, number>;
  /** Kinds that did not work. The others were done all the same. */
  failed: string[];
  /** Kinds that may have more than one run deletes: the rest goes the next day. */
  unfinished: string[];
  /** Story 16.10: only while an older key is set (root-keys.ts): how many stored values were sealed with the new one, and how many are not yet. */
  keys?: { moved: number; left: number; unreadable: number };
}

export async function dailyCleanUp(env: StudioApiEnv, nowMs = Date.now()): Promise<CleanUpReport> {
  const db = env.STUDIO_DB;
  await ensureStudioD1Schema(db);
  const report: CleanUpReport = { deleted: {}, failed: [], unfinished: [] };
  const step = async (name: string, work: () => Promise<number>): Promise<number> => {
    try {
      const count = await work();
      if (count > 0) report.deleted[name] = (report.deleted[name] ?? 0) + count;
      return count;
    } catch (error) {
      console.error("daily clean-up failed:", name, error instanceof Error ? error.message : "unknown error");
      report.failed.push(name);
      return 0;
    }
  };

  // Every kind gets its turn before one that has a lot gets a second one.
  let open = Object.entries(whatIsOver(nowMs));
  for (let round = 0; round < ROUNDS && open.length > 0; round++) {
    const more: typeof open = [];
    for (const [name, over] of open) if ((await step(name, () => deleteSome(db, over))) >= ROWS_PER_STEP) more.push([name, over]);
    open = more;
  }
  report.unfinished = open.map(([name]) => name);

  // Before what may have to open a token to end it.
  if (oldKeysSet(env).length > 0) {
    await step("storedSecrets", async () => {
      const { moved, left, unreadable } = await resealStoredValues(env);
      report.keys = { moved, left, unreadable };
      if (left > 0) report.unfinished.push("storedSecrets");
      return 0;
    });
  }

  await step("oldRunData", async () => {
    const { deleted, failed, left } = await deleteOldRunData(env, nowMs);
    for (const [name, count] of Object.entries(deleted)) if (count > 0) report.deleted[name] = count;
    if (failed) report.failed.push("oldRunData");
    if (left > 0) report.unfinished.push("oldRunData");
    return 0;
  });
  await step("deletedProjects", async () => {
    const platform = { sandboxPlatformFor: (project: string) => studioSandboxPlatformFor(env, project) };
    // All that is left of deletions: the contents of projects, sign-ins at Cloudflare, live connections of deleted people.
    const { purged, failed, otherFailed, left, cloudflareNotConfirmed } = await finishOpenDeletions(env, platform, {
      projects: PURGES_PER_RUN,
      ms: PURGES_MS,
    });
    if (failed.length > 0) report.failed.push("deletedProjects");
    if (otherFailed) report.failed.push("deletions");
    if (left > failed.length) report.unfinished.push("deletedProjects");
    if (cloudflareNotConfirmed > 0)
      console.error("daily clean-up: Cloudflare did not confirm the end of sign-ins of something deleted:", cloudflareNotConfirmed);
    return purged.length;
  });
  // Last, because it may have to wait for Cloudflare.
  await step("unfinishedConnections", async () => {
    const { ended, left, failed } = await endUnfinishedConnections(env, nowMs);
    if (failed) report.failed.push("unfinishedConnections");
    if (left > 0) report.unfinished.push("unfinishedConnections");
    return ended;
  });
  return report;
}

/** The cron trigger. It fails when a part failed, so that Cloudflare shows the run as failed and an alert can see it. */
export async function runDailyCleanUp(env: StudioApiEnv): Promise<void> {
  const report = await dailyCleanUp(env);
  console.log(JSON.stringify({ event: "daily_clean_up", ...report }));
  if (report.failed.length > 0) throw new Error(`The daily clean-up failed for: ${report.failed.join(", ")}`);
}
