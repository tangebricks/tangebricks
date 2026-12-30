// Story 16.9: the daily clean-up's part for runs, their steps, logs and counts that are older than the project's settings.
//
// Only what Studio itself holds: its database, and the copies in the project's Blueprint DO. An app in somebody's own
// Cloudflare account keeps its data by its own setting.
//
// The DO's copies go first and a run goes only after its steps. So when something fails, the row in the database is still there
// for the next day, and the page of a run that is gone never finds an old copy.
import type { D1Like } from "@tangebricks/sdk";
import type { StudioApiEnv } from "./blueprint-do.ts";
import { getBlueprintStub } from "./blueprint-stub.ts";
import { retentionSettingsOf } from "./retention-settings.ts";

const DAY_MS = 86_400_000;
const ROWS_PER_STEP = 500;
const PROJECTS_PER_RUN = 150;
/** A Worker may send 1,000 statements in one run; the rest of the clean-up needs some too. */
const STATEMENTS_PER_RUN = 700;
/** So that one project with a lot does not take the whole day. */
const STATEMENTS_PER_PROJECT = 150;
const MS_PER_RUN = 4 * 60_000;
/** A run that has not ended is kept until nothing was heard of it for this long: the longest time that can be set. */
const UNFINISHED_DAYS = 90;

/** When old data of a project was last looked for, and when the last of it was deleted. Made with the guards in stored-data.ts. */
export const DATA_SWEEPS_DDL = "CREATE TABLE IF NOT EXISTS studio_data_sweeps (project_id TEXT PRIMARY KEY, tried_at TEXT NOT NULL, done_at TEXT)";

/** Runs before `before` go, per environment; `other` is for a run whose environment is not known. */
export interface RunCutoffs {
  preview: string;
  production: string;
  other: string;
  unfinished: string;
}

/** For the database and the DO: a run (alias `r`) that is over by its environment's setting. Binds: cutoffs in the order of cutoffBinds. */
export const oldRunSql = (steps: string) => `CASE WHEN r.status IN ('succeeded', 'failed')
  THEN COALESCE(r.ended_at, r.started_at) < CASE COALESCE(r.env_name, CASE WHEN r.trigger_type = 'rehearsal' THEN 'preview' END)
    WHEN 'preview' THEN ? WHEN 'production' THEN ? ELSE ? END
  ELSE r.started_at < ? AND NOT EXISTS (SELECT 1 FROM ${steps} s WHERE s.run_id = r.run_id AND s.created_at >= ?) END`;
export const cutoffBinds = (cut: RunCutoffs) => [cut.preview, cut.production, cut.other, cut.unfinished, cut.unfinished];

/** When the clean-up last deleted everything of `project` that was old, or null. */
export async function lastDataSweep(db: D1Like, project: string): Promise<string | null> {
  return (await db.prepare("SELECT done_at FROM studio_data_sweeps WHERE project_id = ?").bind(project).first<{ done_at: string | null }>())?.done_at ?? null;
}

export interface OldRunData {
  deleted: Record<"runs" | "runSteps" | "logs" | "requestCounts" | "queueCounts", number>;
  failed: boolean;
  /** Projects whose turn did not come, or that still have something old. */
  left: number;
}

export async function deleteOldRunData(env: StudioApiEnv, nowMs: number): Promise<OldRunData> {
  const db = env.STUDIO_DB;
  const deleted: OldRunData["deleted"] = { runs: 0, runSteps: 0, logs: 0, requestCounts: 0, queueCounts: 0 };
  const stopAt = Date.now() + MS_PER_RUN;
  let statements = STATEMENTS_PER_RUN;
  let failed = false;
  const now = new Date(nowMs).toISOString();
  const due =
    "FROM projects p LEFT JOIN studio_data_sweeps w ON w.project_id = p.project_id WHERE w.tried_at IS NULL OR w.tried_at < ? OR w.done_at IS NULL OR w.done_at < ?";
  const today = new Date(nowMs - DAY_MS / 2).toISOString();
  const count = async () => Number((await db.prepare(`SELECT COUNT(*) AS n ${due}`).bind(today, today).first<{ n: number }>())?.n ?? 0);
  if ((await count()) === 0) return { deleted, failed, left: 0 };
  // The one that waited longest first, also when its last try failed.
  const projects = await db.prepare(`SELECT p.project_id AS id ${due} ORDER BY w.tried_at LIMIT ?`).bind(today, today, PROJECTS_PER_RUN).all<{ id: string }>();

  /** False when the project still has something old and nothing went wrong. */
  const sweep = async (id: string, most: number): Promise<boolean> => {
    let done = false;
    let wrong = false;
    let used = 3; // the settings, what is old, and the mark below
    try {
      const settings = await retentionSettingsOf(db, id);
      const before = (days: number) => new Date(nowMs - days * DAY_MS).toISOString();
      const all = Object.values(settings);
      const longest = (days: (s: (typeof all)[number]) => number) => before(Math.max(...all.map(days)));
      const runs: RunCutoffs = {
        preview: before(settings.preview.runRetentionDays),
        production: before(settings.production.runRetentionDays),
        other: longest((s) => s.runRetentionDays),
        unfinished: before(UNFINISHED_DAYS),
      };
      const logs = [
        before(settings.preview.telemetryRetentionDays),
        before(settings.production.telemetryRetentionDays),
        longest((s) => s.telemetryRetentionDays),
      ];
      const mine = Math.min(statements, most);
      let more = true;
      while (more && used < mine && Date.now() < stopAt) {
        more = await deleteCopies(env, id, runs);
        used += 1;
      }
      if (!more) {
        const steps = oldRows(id, runs, logs);
        const old = await db
          .prepare(
            `SELECT ${steps
              .map(({ table, where }) => `EXISTS (SELECT 1 FROM ${table} t WHERE ${where})`)
              .map((sql, i) => `${sql} AS n${i}`)
              .join(", ")}`,
          )
          .bind(...steps.flatMap(({ binds }) => binds))
          .first<Record<string, number>>();
        // An old run with steps does not count as old yet, so runs go along whenever steps do.
        const isOld = (i: number) => Number(old?.[`n${i}`]) === 1;
        let open = steps.filter(({ name }, i) => isOld(i) || (name === "runs" && isOld(0)));
        while (open.length > 0 && used < mine && Date.now() < stopAt) {
          const results = await db.batch(
            open.map(({ table, where, binds }) =>
              db.prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT t.rowid FROM ${table} t WHERE ${where} LIMIT ${ROWS_PER_STEP})`).bind(...binds),
            ),
          );
          used += open.length;
          const gone = results.map((result) => Number(result.meta?.changes ?? 0));
          open.forEach(({ name }, i) => (deleted[name] += gone[i]!));
          const stepsLeft = open.some(({ name }, i) => name === "runSteps" && gone[i]! >= ROWS_PER_STEP);
          open = open.filter(({ name }, i) => gone[i]! >= ROWS_PER_STEP || (name === "runs" && stepsLeft));
        }
        done = open.length === 0;
      }
    } catch (error) {
      failed = true;
      wrong = true;
      console.error("daily clean-up could not delete old run data of a project:", error instanceof Error ? error.message : "unknown error");
    }
    // Not for a project that was deleted meanwhile.
    await db
      .prepare(
        `INSERT INTO studio_data_sweeps (project_id, tried_at, done_at) SELECT ?1, ?2, ?3 WHERE EXISTS (SELECT 1 FROM projects WHERE project_id = ?1)
         ON CONFLICT(project_id) DO UPDATE SET tried_at = excluded.tried_at, done_at = COALESCE(excluded.done_at, done_at)`,
      )
      .bind(id, now, done ? now : null)
      .run();
    statements -= used;
    return done || wrong;
  };
  const unfinished: string[] = [];
  const mayGoOn = () => statements > 0 && Date.now() < stopAt;
  for (const { id } of projects.results ?? []) if (mayGoOn() && !(await sweep(id, STATEMENTS_PER_PROJECT))) unfinished.push(id);
  // What is left of the day goes to those with a lot.
  for (const id of unfinished) if (mayGoOn()) await sweep(id, statements);
  return { deleted, failed, left: await count() };
}

/** One small step in the project's DO. True when there may be more. */
async function deleteCopies(env: StudioApiEnv, project: string, cutoffs: RunCutoffs): Promise<boolean> {
  const answer = await getBlueprintStub(env, project).fetch(`http://blueprint-do/telemetry/old?project=${encodeURIComponent(project)}`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(cutoffs),
  });
  if (!answer.ok) throw new Error(`the project's object answered ${answer.status}`);
  return ((await answer.json()) as { more: boolean }).more;
}

interface OldRows {
  name: keyof OldRunData["deleted"];
  table: string;
  where: string;
  binds: string[];
}

/** What is old in the database for one project, in the order it goes: a run after its steps. */
function oldRows(project: string, runs: RunCutoffs, logs: string[]): OldRows[] {
  const cut = cutoffBinds(runs);
  const oldRuns = `SELECT r.run_id FROM px_runs r WHERE r.project_id = ? AND ${oldRunSql("px_step_events")}`;
  const some = (name: OldRows["name"], table: string, where: string, ...binds: string[]): OldRows => ({
    name,
    table,
    where: `t.project_id = ? AND ${where}`,
    binds: [project, ...binds],
  });
  const byEnv = (time: string) => `${time} < CASE t.env_name WHEN 'preview' THEN ? WHEN 'production' THEN ? ELSE ? END`;
  return [
    some("runSteps", "px_step_events", `t.run_id IN (${oldRuns})`, project, ...cut),
    // Steps whose run was never reported.
    some("runSteps", "px_step_events", "t.created_at < ? AND NOT EXISTS (SELECT 1 FROM px_runs r WHERE r.run_id = t.run_id)", runs.other),
    some(
      "runs",
      "px_runs",
      `t.run_id IN (${oldRuns}) AND NOT EXISTS (SELECT 1 FROM px_step_events s WHERE s.run_id = t.run_id AND s.project_id = t.project_id)`,
      project,
      ...cut,
    ),
    some("logs", "px_logs", byEnv("t.ts"), ...logs),
    some("requestCounts", "px_http_rollups", byEnv("t.bucket_minute"), ...logs),
    some("queueCounts", "px_queue_metrics", byEnv("t.updated_at"), ...logs),
  ];
}

/** In the DO: one small step through its copies. True when there may be more. */
export function deleteOldCopies(storage: DurableObjectStorage, cutoffs: RunCutoffs): boolean {
  const oldRuns = `SELECT r.run_id FROM telemetry_runs r WHERE ${oldRunSql("telemetry_events")}`;
  const cut = cutoffBinds(cutoffs);
  const some = (table: string, where: string, ...binds: string[]) =>
    storage.sql
      .exec(`DELETE FROM ${table} WHERE rowid IN (SELECT t.rowid FROM ${table} t WHERE ${where} LIMIT ${ROWS_PER_STEP}) RETURNING 1`, ...binds)
      .toArray().length;
  return storage.transactionSync(() => {
    const gone = [
      some("telemetry_events", `t.run_id IN (${oldRuns})`, ...cut),
      some("telemetry_events", "t.created_at < ? AND NOT EXISTS (SELECT 1 FROM telemetry_runs r WHERE r.run_id = t.run_id)", cutoffs.other),
      some("telemetry_runs", `t.run_id IN (${oldRuns}) AND NOT EXISTS (SELECT 1 FROM telemetry_events s WHERE s.run_id = t.run_id)`, ...cut),
    ];
    return gone.some((n) => n >= ROWS_PER_STEP);
  });
}
