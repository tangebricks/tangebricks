import type { D1Like } from "./d1.ts";

/**
 * Story 14.54: what an assembled app does each time its Cron Trigger fires. The assembler emits one call to
 * `runAppSchedules` with the app's jobs.
 *
 * An app can sleep: its Cron Trigger was off, or an older deploy had no handler for it. The hourly mark (the clock row)
 * tells. After a sleep no slot from before is run: every job gets `firesFrom`, and rows due before it only move on.
 */
export interface AppScheduleController {
  scheduledTime?: number;
  cron?: string;
}
export interface AppScheduleEnv {
  DB: D1Like;
  PX_RUN_RETENTION_DAYS?: number | string;
  [key: string]: unknown;
}
export interface DueScheduleRow {
  id: string;
  workspace_id: string;
  brick_id: string;
  schedule_id: string;
  cron_expression: string;
  payload_json: string;
  next_run_at: string;
}
export interface AppScheduleInput {
  controller: AppScheduleController;
  env: AppScheduleEnv;
  ctx?: unknown;
  /** This brick's px_schedules rows that are due and were claimed by this run. */
  dueRows: DueScheduleRow[];
  /** ISO time. A slot before it belongs to a time the app was not running its jobs, and is not run. */
  firesFrom: string;
}
export interface AppScheduleJob {
  brickId: string;
  id: string;
  run(input: AppScheduleInput): Promise<unknown>;
}

/** The clock: one row of px_schedules that is never active, so nothing runs it. */
export const SCHEDULE_CLOCK_ID = "px:clock";
const CLOCK_EVERY_MS = 60 * 60_000 - 30_000;
/** Without a mark for this long the app slept. A shorter gap is an outage, and each schedule's own catch-up rule holds. */
export const SCHEDULE_SLEEP_MS = 86_400_000;
/** The slot that is due right now, when the app wakes, is still run. */
const DUE_NOW_MS = 2 * 60_000;
const DUE_ROWS_PER_RUN = 500;

const MIN_RETENTION_STEPS = 250;
const MAX_RETENTION_STEPS = 5000;
const RETENTION_RUNS = 100;
/**
 * A run that never ended (its Worker crashed, say) is deleted when it began this long ago and has no newer step. No run can
 * still be at work by then. A run never sleeps or waits for an event: each node is one Workflow step, at most 5 tries of 60
 * seconds with 30 seconds of pauses between them (packages/runtime/src/step-policy.ts), so 5.5 minutes. Cloudflare allows
 * 1,024 steps on the Free plan and 10,000 on Paid unless configured higher, which no deploy does
 * (https://developers.cloudflare.com/workflows/reference/limits/): 38 days, one node after another. The rest is margin, for
 * the time an instance is queued. Studio's own clean-up uses the same 90 days.
 */
const UNFINISHED_RUN_DAYS = 90;

const DAY_MS = 86_400_000;
const text = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function runAppSchedules(input: {
  controller?: AppScheduleController;
  env: AppScheduleEnv;
  ctx?: unknown;
  jobs: readonly AppScheduleJob[];
}): Promise<void> {
  const { env, ctx } = input;
  const controller = input.controller ?? {};
  const db = env.DB;
  const nowMs = controller.scheduledTime ?? Date.now();
  const { firesFrom, hourly } = await readClock(
    db,
    nowMs,
    input.jobs.map((job) => `${job.brickId}/${job.id}`),
  );
  const due = await claimDue(db, new Date(nowMs).toISOString());

  // One failing job does not stop the others, but the run counts as failed: Cloudflare shows it in the cron's history.
  const errors: unknown[] = [];
  const attempt = async (name: string, work: () => Promise<unknown>) => {
    try {
      await work();
    } catch (error) {
      errors.push(error);
      console.error(JSON.stringify({ event: "timed_job_failed", job: name, message: text(error) }));
    }
  };
  for (const job of input.jobs) {
    const dueRows = due.filter((row) => row.brick_id === job.brickId);
    await attempt(`${job.brickId}/${job.id}`, () => job.run({ controller, env, ctx, dueRows, firesFrom: firesFrom[`${job.brickId}/${job.id}`]! }));
  }
  if (hourly) await attempt("run-retention", () => deleteOldRuns(db, env, nowMs));
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, `${errors.length} timed jobs failed: ${errors.map(text).join("; ")}`);
}

/**
 * Reads the clock and marks it, about once an hour and when the app's jobs change. It keeps a time for each job: one that was
 * taken out of the app and comes back slept too, while the others kept the clock going.
 */
async function readClock(db: D1Like, nowMs: number, jobs: readonly string[]): Promise<{ firesFrom: Record<string, string>; hourly: boolean }> {
  const row = await db
    .prepare("SELECT last_run_at, payload_json FROM px_schedules WHERE id = ?")
    .bind(SCHEDULE_CLOCK_ID)
    .first<{ last_run_at: string | null; payload_json: string }>();
  const last = row?.last_run_at ? Date.parse(row.last_run_at) : Number.NaN;
  const awake = nowMs - last <= SCHEDULE_SLEEP_MS;
  let before: Record<string, string> = {};
  if (awake) {
    try {
      before = (JSON.parse(row!.payload_json) as { firesFrom?: Record<string, string> }).firesFrom ?? {};
    } catch {
      // An unreadable mark counts as none.
    }
  }
  const wokeAt = new Date(nowMs - DUE_NOW_MS).toISOString();
  const firesFrom = Object.fromEntries(jobs.map((job) => [job, before[job] ?? wokeAt]));
  const same = jobs.every((job) => before[job] !== undefined) && Object.keys(before).length === Object.keys(firesFrom).length;
  if (same && nowMs - last < CLOCK_EVERY_MS) return { firesFrom, hourly: false };
  const nowIso = new Date(nowMs).toISOString();
  await db
    .prepare(
      "INSERT INTO px_schedules (id, workspace_id, brick_id, schedule_id, cron_expression, payload_json, active, next_run_at, last_run_at, created_at) " +
        "VALUES (?, 'px:platform', 'px', 'clock', '0 * * * *', ?, 0, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET payload_json = excluded.payload_json, last_run_at = excluded.last_run_at",
    )
    .bind(SCHEDULE_CLOCK_ID, JSON.stringify({ firesFrom }), nowIso, nowIso, nowIso)
    .run();
  return { firesFrom, hourly: true };
}

/** Claims the due rows in one statement: an overlapping run finds them moved a minute on, and gets none. */
async function claimDue(db: D1Like, nowIso: string): Promise<DueScheduleRow[]> {
  return (
    await db
      .prepare(
        // tenant-lint: allow the app's timer claims the due schedules of every workspace; each brick then works in the row's own workspace
        "UPDATE px_schedules SET next_run_at = datetime(?, '+1 minute'), last_run_at = ? WHERE active = 1 AND datetime(next_run_at) <= datetime(?) " +
          "AND id IN (SELECT id FROM px_schedules WHERE active = 1 AND datetime(next_run_at) <= datetime(?) ORDER BY datetime(next_run_at) LIMIT ?) " +
          "RETURNING id, workspace_id, brick_id, schedule_id, cron_expression, payload_json, next_run_at",
      )
      .bind(nowIso, nowIso, nowIso, nowIso, DUE_ROWS_PER_RUN)
      .all<DueScheduleRow>()
  ).results;
}

export const RETENTION_SQL = {
  index: "CREATE INDEX IF NOT EXISTS idx_px_runs_started ON px_runs(started_at)",
  /** How many of the newest ?2 step events are not older than ?1: what the app wrote, counted no further than ?2. */
  written: "SELECT COUNT(*) AS n FROM (SELECT created_at FROM px_step_events ORDER BY seq DESC LIMIT ?2) WHERE created_at >= ?1",
  /** Runs that ended before the cutoff (?1), and runs that never ended and are certainly dead (?2, see UNFINISHED_RUN_DAYS). */
  runs:
    "SELECT run_id FROM px_runs WHERE started_at < ?1 AND ((status IN ('succeeded', 'failed') AND (ended_at IS NULL OR ended_at < ?1)) " +
    "OR (status IN ('queued', 'running') AND started_at < ?2 AND NOT EXISTS (SELECT 1 FROM px_step_events s WHERE s.run_id = px_runs.run_id AND s.created_at >= ?2))) " +
    "ORDER BY started_at LIMIT ?3",
  steps: "DELETE FROM px_step_events WHERE seq IN (SELECT seq FROM px_step_events WHERE run_id IN (SELECT value FROM json_each(?1)) LIMIT ?2)",
  emptied:
    "DELETE FROM px_runs WHERE run_id IN (SELECT value FROM json_each(?1)) AND NOT EXISTS (SELECT 1 FROM px_step_events s WHERE s.run_id = px_runs.run_id)",
} as const;

/**
 * Deletes a piece of the runs that ended more than PX_RUN_RETENTION_DAYS (14, at least 7) ago, with their steps. A piece is
 * small because each deleted row also costs a write per index, and a D1 database on the Free plan has 100,000 a day. It is
 * twice what the app wrote in the last hour when that is more, so that an app that writes a lot never falls behind.
 */
export async function deleteOldRuns(db: D1Like, env: Pick<AppScheduleEnv, "PX_RUN_RETENTION_DAYS">, nowMs: number): Promise<void> {
  const days = Math.min(36_500, Math.max(7, Math.floor(Number(env.PX_RUN_RETENTION_DAYS ?? 14) || 14)));
  const before = (n: number) => new Date(nowMs - n * DAY_MS).toISOString();
  let steps: number;
  let runs: Array<{ run_id: string }>;
  try {
    await db.prepare(RETENTION_SQL.index).run();
    const written = await db
      .prepare(RETENTION_SQL.written)
      .bind(new Date(nowMs - 3_600_000).toISOString(), MAX_RETENTION_STEPS / 2)
      .first<{ n: number }>();
    steps = Math.max(MIN_RETENTION_STEPS, 2 * (written?.n ?? 0));
    runs = (
      await db
        .prepare(RETENTION_SQL.runs)
        .bind(before(days), before(Math.max(days, UNFINISHED_RUN_DAYS)), Math.max(RETENTION_RUNS, Math.floor(steps / 2)))
        .all<{ run_id: string }>()
    ).results;
  } catch (error) {
    // An app without workflows has no run tables.
    if (/no such table: \W*(main\.)?px_(runs|step_events)\b/i.test(text(error))) return;
    throw error;
  }
  if (runs.length === 0) return;
  const ids = JSON.stringify(runs.map((r) => r.run_id));
  await db.batch([db.prepare(RETENTION_SQL.steps).bind(ids, steps), db.prepare(RETENTION_SQL.emptied).bind(ids)]);
}
