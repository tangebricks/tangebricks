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
import { addMissingColumns } from "./studio-schema-check.ts";

const DAY_MS = 86_400_000;
const ROWS_PER_STEP = 500;
const PROJECTS_PER_RUN = 100;
/** A Worker may send 1,000 statements in one run; the rest of the clean-up needs some too. */
const STATEMENTS_PER_RUN = 700;
const MS_PER_RUN = 4 * 60_000;
/** A run that has not ended is kept until nothing was heard of it for this long: the longest time that can be set. */
const UNFINISHED_DAYS = 90;

/** Studio's own additions to the tables of runs: after ensureTelemetryTables, which makes them. False when one is missing. */
export async function ensureRunDataSchema(db: D1Like): Promise<boolean> {
  await db.prepare("CREATE TABLE IF NOT EXISTS studio_data_sweeps (project_id TEXT PRIMARY KEY, tried_at TEXT NOT NULL, done_at TEXT)").run();
  return addMissingColumns(db, [{ table: "px_runs", column: "env_name", type: "TEXT" }]);
}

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

  for (const { id } of projects.results ?? []) {
    if (statements <= 0 || Date.now() > stopAt) break;
    let done = false;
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
      statements -= 4;
      let more = true;
      while (more && statements > 0 && Date.now() < stopAt) {
        more = await deleteCopies(env, id, runs);
        statements -= 1;
      }
      while (!more && !done && statements > 0 && Date.now() < stopAt) {
        const counts = await deleteStep(db, id, runs, logs);
        statements -= 6;
        for (const [name, n] of Object.entries(counts)) deleted[name as keyof typeof counts] += n;
        done = Object.values(counts).every((n) => n < ROWS_PER_STEP);
      }
    } catch (error) {
      failed = true;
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
  }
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

/** One small step in the database, for one project. */
async function deleteStep(db: D1Like, project: string, runs: RunCutoffs, logs: string[]) {
  const cut = cutoffBinds(runs);
  const oldRuns = `SELECT r.run_id FROM px_runs r WHERE r.project_id = ? AND ${oldRunSql("px_step_events")}`;
  const some = (table: string, where: string, ...binds: unknown[]) =>
    db
      .prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT t.rowid FROM ${table} t WHERE t.project_id = ? AND ${where} LIMIT ${ROWS_PER_STEP})`)
      .bind(project, ...binds);
  const byEnv = (time: string) => `${time} < CASE t.env_name WHEN 'preview' THEN ? WHEN 'production' THEN ? ELSE ? END`;
  const results = await db.batch([
    some("px_step_events", `t.run_id IN (${oldRuns})`, project, ...cut),
    // Steps whose run was never reported.
    some("px_step_events", "t.created_at < ? AND NOT EXISTS (SELECT 1 FROM px_runs r WHERE r.run_id = t.run_id)", runs.other),
    some(
      "px_runs",
      `t.run_id IN (${oldRuns}) AND NOT EXISTS (SELECT 1 FROM px_step_events s WHERE s.run_id = t.run_id AND s.project_id = t.project_id)`,
      project,
      ...cut,
    ),
    some("px_logs", byEnv("t.ts"), ...logs),
    some("px_http_rollups", byEnv("t.bucket_minute"), ...logs),
    some("px_queue_metrics", byEnv("t.updated_at"), ...logs),
  ]);
  const gone = results.map((result) => Number(result.meta?.changes ?? 0));
  return { runSteps: gone[0]! + gone[1]!, runs: gone[2]!, logs: gone[3]!, requestCounts: gone[4]!, queueCounts: gone[5]! };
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
