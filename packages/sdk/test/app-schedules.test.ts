// Story 14.54: what an assembled app does when its Cron Trigger fires, in workerd against a real local D1.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { RETENTION_SQL, SCHEDULE_CLOCK_ID, applyMigration, deleteOldRuns, runAppSchedules } from "../src/index.ts";
import type { AppScheduleInput, D1Like } from "../src/index.ts";

const db = env.DB as unknown as D1Like;
const NOW = Date.parse("2026-06-15T10:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();

const TABLES = `
CREATE TABLE px_schedules (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, brick_id TEXT NOT NULL, schedule_id TEXT NOT NULL, cron_expression TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}', active INTEGER NOT NULL DEFAULT 1, next_run_at TEXT NOT NULL, last_run_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE px_runs (run_id TEXT PRIMARY KEY, status TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT);
CREATE TABLE px_step_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, node_id TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX idx_px_step_events_run_node ON px_step_events(run_id, node_id);`;

beforeEach(async () => {
  expect.hasAssertions();
  for (const table of ["px_schedules", "px_runs", "px_step_events"]) await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  await applyMigration(db, TABLES);
});

const schedule = (id: string, nextRunAt: number, brick = "b") =>
  db
    .prepare("INSERT INTO px_schedules (id, workspace_id, brick_id, schedule_id, cron_expression, next_run_at) VALUES (?, 'ws', ?, ?, '* * * * *', ?)")
    .bind(id, brick, id, iso(nextRunAt))
    .run();
const run = async (id: string, startedAt: number, endedAt: number | null, steps = 1) => {
  await db
    .prepare("INSERT INTO px_runs VALUES (?, ?, ?, ?)")
    .bind(id, endedAt === null ? "running" : "succeeded", iso(startedAt), endedAt === null ? null : iso(endedAt))
    .run();
  for (let i = 0; i < steps; i += 1)
    await db.prepare("INSERT INTO px_step_events (run_id, node_id, created_at) VALUES (?, 'n', ?)").bind(id, iso(startedAt)).run();
};
const ids = async (table: string, column: string) =>
  (await db.prepare(`SELECT DISTINCT ${column} AS v FROM ${table} ORDER BY 1`).all<{ v: string }>()).results.map((r) => r.v);
const tick = async (at: number, jobs = 1) => {
  const seen: AppScheduleInput[] = [];
  const work = Array.from({ length: jobs }, () => ({ brickId: "b", id: "j", run: async (input: AppScheduleInput) => void seen.push(input) }));
  await runAppSchedules({ controller: { scheduledTime: at }, env: { DB: db }, jobs: work });
  return seen[0]!;
};

describe("runAppSchedules", () => {
  test("the first run says that nothing from before it is run, and keeps saying it", async () => {
    await schedule("old", NOW - 90 * DAY);
    const first = await tick(NOW);
    expect(first.firesFrom).toBe(iso(NOW - 120_000));
    expect(first.dueRows.map((r) => r.id)).toEqual(["old"]);
    // Hours later the line is where it was: a row the first run did not get to is still an old one.
    for (let h = 1; h <= 30; h += 1) expect((await tick(NOW + h * HOUR)).firesFrom).toBe(iso(NOW - 120_000));
  });

  test("a gap of hours is an outage, a gap of more than a day is a new sleep", async () => {
    await tick(NOW);
    expect((await tick(NOW + 20 * HOUR)).firesFrom).toBe(iso(NOW - 120_000));
    expect((await tick(NOW + 20 * HOUR + 2 * DAY)).firesFrom).toBe(iso(NOW + 20 * HOUR + 2 * DAY - 120_000));
  });

  test("a job that was taken out for months and comes back runs nothing from that time, though the others kept running", async () => {
    const seen: Record<string, string> = {};
    const fire = (at: number, bricks: string[]) =>
      runAppSchedules({
        controller: { scheduledTime: at },
        env: { DB: db },
        jobs: bricks.map((brickId) => ({ brickId, id: "j", run: async (input: AppScheduleInput) => void (seen[brickId] = input.firesFrom) })),
      });
    await fire(NOW, ["a", "b"]);
    const first = seen.a;
    for (let hour = 1; hour <= 60; hour += 1) await fire(NOW + hour * 3_600_000, ["a"]);
    const back = NOW + 60 * 3_600_000 + 60_000;
    await fire(back, ["a", "b"]);
    expect(seen).toEqual({ a: first, b: iso(back - 120_000) });
    await fire(back + 60_000, ["a", "b"]);
    expect(seen.b).toBe(iso(back - 120_000));
  });

  test("a due row goes to one of two overlapping runs, and only to its own brick", async () => {
    await schedule("mine", NOW - 1000);
    await schedule("other", NOW - 1000, "c");
    const got = await Promise.all([tick(NOW), tick(NOW)]);
    expect(got.flatMap((g) => g.dueRows.map((r) => r.id))).toEqual(["mine"]);
  });

  test("a failing job does not stop the others, and the run fails", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const ran: string[] = [];
    const job = (id: string, fails: boolean) => ({
      brickId: "b",
      id,
      run: async () => {
        ran.push(id);
        if (fails) throw new Error(`${id} broke`);
      },
    });
    const go = (jobs: ReturnType<typeof job>[]) => runAppSchedules({ controller: { scheduledTime: NOW }, env: { DB: db }, jobs });
    await expect(go([job("one", true), job("two", false)])).rejects.toThrow("one broke");
    await expect(go([job("three", true), job("four", true)])).rejects.toThrow("2 timed jobs failed: three broke; four broke");
    expect(ran).toEqual(["one", "two", "three", "four"]);
    quiet.mockRestore();
  });

  test("old runs are deleted once an hour, not every minute", async () => {
    await tick(NOW);
    await run("old", NOW - 40 * DAY, NOW - 40 * DAY);
    await tick(NOW + 60_000);
    expect(await ids("px_runs", "run_id")).toEqual(["old"]);
    await tick(NOW + HOUR);
    expect(await ids("px_runs", "run_id")).toEqual([]);
    expect(await ids("px_step_events", "run_id")).toEqual([]);
  });

  test("the clock is never due and belongs to no workspace", async () => {
    await tick(NOW);
    await tick(NOW + 2 * HOUR);
    expect(await db.prepare("SELECT id, workspace_id, active FROM px_schedules").first()).toEqual({
      id: SCHEDULE_CLOCK_ID,
      workspace_id: "px:platform",
      active: 0,
    });
  });
});

describe("deleteOldRuns", () => {
  test("keeps what is younger than the days, what ended within them, and what still runs", async () => {
    await run("old", NOW - 20 * DAY, NOW - 19 * DAY);
    await run("ended-lately", NOW - 20 * DAY, NOW - 2 * DAY);
    await run("still-running", NOW - 80 * DAY, null);
    await run("young", NOW - DAY, NOW - DAY);
    await deleteOldRuns(db, {}, NOW);
    expect(await ids("px_runs", "run_id")).toEqual(["ended-lately", "still-running", "young"]);
    expect(await ids("px_step_events", "run_id")).toEqual(["ended-lately", "still-running", "young"]);
    await deleteOldRuns(db, { PX_RUN_RETENTION_DAYS: "1" }, NOW); // 7 is the least
    expect(await ids("px_runs", "run_id")).toEqual(["ended-lately", "still-running", "young"]);
  });

  test("a run that never ended goes after 90 days without a new step, not before", async () => {
    await run("crashed", NOW - 91 * DAY, null, 2);
    await run("no-steps", NOW - 91 * DAY, null, 0);
    await run("lately-heard-of", NOW - 200 * DAY, null);
    await db
      .prepare("INSERT INTO px_step_events (run_id, node_id, created_at) VALUES ('lately-heard-of', 'n', ?)")
      .bind(iso(NOW - 89 * DAY))
      .run();
    await run("younger", NOW - 89 * DAY, null);
    await deleteOldRuns(db, {}, NOW);
    expect(await ids("px_runs", "run_id")).toEqual(["lately-heard-of", "younger"]);
    expect(await ids("px_step_events", "run_id")).toEqual(["lately-heard-of", "younger"]);
  });

  const many = (id: string, at: number, n: number) =>
    db
      .prepare(
        "WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ?1) INSERT INTO px_step_events (run_id, node_id, created_at) SELECT ?2, 'n', ?3 FROM c",
      )
      .bind(n, id, iso(at))
      .run();
  const steps = async (id: string) => (await db.prepare("SELECT COUNT(*) AS n FROM px_step_events WHERE run_id = ?").bind(id).first<{ n: number }>())!.n;

  test("a large old table goes in pieces of 250 steps, a run only after its last step", async () => {
    await run("a", NOW - 40 * DAY, NOW - 40 * DAY, 0);
    await many("a", NOW - 40 * DAY, 300);
    await deleteOldRuns(db, {}, NOW);
    expect([await steps("a"), await ids("px_runs", "run_id")]).toEqual([50, ["a"]]);
    await deleteOldRuns(db, {}, NOW);
    expect([await steps("a"), await ids("px_runs", "run_id")]).toEqual([0, []]);
  });

  test("an app that writes more deletes twice what it wrote in the last hour, at most 5,000", async () => {
    await run("old", NOW - 40 * DAY, NOW - 40 * DAY, 0);
    await run("new", NOW - 60_000, null, 0);
    await many("old", NOW - 40 * DAY, 8000);
    await many("new", NOW - 2 * HOUR, 1000); // not in the last hour
    await many("new", NOW - 60_000, 400);
    await deleteOldRuns(db, {}, NOW);
    expect(await steps("old")).toBe(8000 - 800);
    await many("new", NOW - 60_000, 6000);
    await deleteOldRuns(db, {}, NOW);
    expect(await steps("old")).toBe(8000 - 800 - 5000);
    expect(await steps("new")).toBe(7400);
  });

  test("every statement uses an index", async () => {
    await deleteOldRuns(db, {}, NOW);
    const plan = async (sql: string, ...binds: unknown[]) =>
      (
        await db
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .bind(...binds)
          .all<{ detail: string }>()
      ).results
        .map((r) => r.detail)
        .join("\n");
    const plans = [
      await plan(RETENTION_SQL.runs, iso(NOW), iso(NOW), 100),
      await plan(RETENTION_SQL.steps, '["a"]', 100),
      await plan(RETENTION_SQL.emptied, '["a"]'),
    ];
    expect(plans[0]).toContain("SEARCH px_runs USING INDEX idx_px_runs_started (started_at<?)");
    expect(plans[1]).toContain("USING COVERING INDEX idx_px_step_events_run_node (run_id=?)");
    for (const p of plans) expect(p).not.toMatch(/SCAN (px_|s\b)/);
  });

  test("an app without run tables has nothing to delete; another error is not swallowed", async () => {
    await db.prepare("DROP TABLE px_runs").run();
    await expect(deleteOldRuns(db, {}, NOW)).resolves.toBeUndefined();
    await db.prepare("CREATE TABLE px_runs (run_id TEXT)").run();
    await expect(deleteOldRuns(db, {}, NOW)).rejects.toThrow(/started_at/);
  });
});
