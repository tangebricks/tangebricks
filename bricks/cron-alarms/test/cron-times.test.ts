// Story 14.54: when a schedule runs. All five fields count, in UTC, and a slot nobody was there for is not made up.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import migration0001 from "../migrations/0001_cron_alarms.sql?raw";
import migration0002 from "../migrations/0002_catch_up.sql?raw";
import { CronService, MOVES_PER_RUN, computeNextRun, createScheduleRoutes, matchesCron, nextRunOrNull, runScheduledCronAlarms } from "../src/index.ts";

const db = env.DB as D1Like;
const WS = "ws_times";
const FROM = "2026-06-15T10:20:30.000Z"; // a Monday
const next = (cron: string, from = FROM) => computeNextRun(cron, new Date(from)).toISOString().slice(0, 16);

beforeEach(async () => {
  expect.hasAssertions();
  for (const table of ["cron_history", "cron_schedules", "px_schedules"]) await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  await applyMigration(db, migration0001);
  await applyMigration(db, migration0002);
});

describe("computeNextRun", () => {
  test.each([
    ["* * * * *", "2026-06-15T10:21"],
    ["*/5 * * * *", "2026-06-15T10:25"],
    ["*/7 * * * *", "2026-06-15T10:21"],
    ["*/40 * * * *", "2026-06-15T10:40"],
    ["10-12 * * * *", "2026-06-15T11:10"],
    ["30 * * * *", "2026-06-15T10:30"],
    ["0 9 * * *", "2026-06-16T09:00"],
    ["0 11 * * *", "2026-06-15T11:00"],
    ["*/15 22-2 * * *", "2026-06-15T22:00"],
    ["0 */6 * * *", "2026-06-15T12:00"],
    ["0 9 * * 1-5", "2026-06-16T09:00"],
    ["0 9 * * 0", "2026-06-21T09:00"],
    ["0 9 * * 5-1", "2026-06-19T09:00"],
    ["0 0 1 * *", "2026-07-01T00:00"],
    ["0 0 31 * *", "2026-07-31T00:00"],
    ["0 0 */10 * *", "2026-06-21T00:00"],
    ["59 23 31 12 *", "2026-12-31T23:59"],
    ["0 0 1 1 *", "2027-01-01T00:00"],
    ["0 0 29 2 *", "2028-02-29T00:00"],
    ["0 0 * */6 *", "2026-07-01T00:00"],
    // Both day fields set: either one is enough. With a star in one of them, both must fit.
    ["0 0 20 * 3", "2026-06-17T00:00"],
    ["0 0 */2 * 1", "2026-06-29T00:00"],
  ])("%s", (cron, expected) => {
    expect(next(cron)).toBe(expected);
    expect(matchesCron(cron, new Date(`${expected}:00Z`))).toBe(true);
  });

  test("a daily schedule names one slot a day", () => {
    let at = new Date(FROM);
    const days: string[] = [];
    for (let i = 0; i < 3; i += 1) days.push((at = computeNextRun("0 9 * * *", at)).toISOString());
    expect(days).toEqual(["2026-06-16T09:00:00.000Z", "2026-06-17T09:00:00.000Z", "2026-06-18T09:00:00.000Z"]);
  });

  test("29 February is found across a century without one, and a date that never comes is null", () => {
    expect(next("0 0 29 2 *", "2096-03-01T00:00:00Z")).toBe("2104-02-29T00:00");
    expect(nextRunOrNull("0 0 31 2 *", new Date(FROM))).toBeNull();
    expect(() => computeNextRun("0 0 31 2 *")).toThrow("never runs");
  });
});

describe("what a run does with old slots", () => {
  const fetcher = vi.fn(async () => new Response(null, { status: 204 }));
  const service = () => new CronService(db, 50, undefined, fetcher, { resolveHost: async () => ["93.184.216.34"] });
  beforeEach(() => void fetcher.mockClear());
  const schedule = async (cron: string, slot: string, catchUp: "once" | "all" | "skip" = "once") => {
    const made = await service().createSchedule(WS, cron, { targetUrl: "https://example.com/hook", catchUp });
    if (!made.ok) throw new Error(made.error);
    await db.prepare("UPDATE cron_schedules SET next_run_at = ? WHERE id = ?").bind(slot, made.schedule.id).run();
    return made.schedule.id;
  };
  const stored = (id: string) => db.prepare("SELECT next_run_at, active FROM cron_schedules WHERE id = ?").bind(id).first();
  const NOW = new Date("2026-06-15T10:20:00.000Z");
  const FIRES_FROM = "2026-06-15T10:18:00.000Z";

  test("a slot from before firesFrom moves to the next one, whatever the catch-up policy, and calls nothing", async () => {
    const all = [await schedule("0 9 * * *", "2026-02-01T09:00:00.000Z"), await schedule("*/5 * * * *", "2026-02-01T09:00:00.000Z", "all")];
    expect(await service().triggerDueSchedules(NOW, undefined, FIRES_FROM)).toEqual([]);
    expect(fetcher).not.toHaveBeenCalled();
    expect(await stored(all[0]!)).toEqual({ next_run_at: "2026-06-16T09:00:00.000Z", active: 1 });
    expect(await stored(all[1]!)).toEqual({ next_run_at: "2026-06-15T10:25:00.000Z", active: 1 });
    // Then it runs as usual.
    expect(await service().triggerDueSchedules(new Date("2026-06-15T10:25:00.000Z"), undefined, FIRES_FROM)).toHaveLength(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  test("without a sleep a missed slot follows its policy, as before", async () => {
    await schedule("*/5 * * * *", "2026-06-15T10:05:00.000Z", "all");
    expect(await service().triggerDueSchedules(NOW, undefined, "2026-06-01T00:00:00.000Z")).toHaveLength(4);
  });

  test.each(["once", "all"] as const)(
    "a run that is cut off during the call leaves a row that says so, and the slot is not called again: %s",
    async (policy) => {
      const id = await schedule("*/5 * * * *", "2026-06-15T10:20:00.000Z", policy);
      let answer!: (response: Response) => void;
      fetcher.mockImplementationOnce(() => new Promise<Response>((resolve) => (answer = resolve)));
      const run = service().triggerDueSchedules(NOW);
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
      // The run stops here: this is all that is left of it.
      const [row, ...more] = await service().getHistory(WS, id);
      expect(more).toEqual([]);
      expect(row).toMatchObject({ scheduled_time: "2026-06-15T10:20:00.000Z", status: "failure", response_summary: expect.stringMatching(/^NO_OUTCOME: /) });
      expect(await service().triggerDueSchedules(NOW)).toEqual([]);
      expect(fetcher).toHaveBeenCalledTimes(1);
      // One that does end writes its outcome into the same row.
      answer(new Response(null, { status: 204 }));
      const [done] = await run;
      expect(await service().getHistory(WS, id)).toEqual([done]);
      expect(done).toMatchObject({ id: row!.id, status: "success" });
    },
  );

  test("when the history row can't be written the slot stays due and nothing is called", async () => {
    const id = await schedule("*/5 * * * *", "2026-06-15T10:20:00.000Z");
    await db.prepare("ALTER TABLE cron_history RENAME TO cron_history_away").run();
    await expect(service().triggerDueSchedules(NOW)).rejects.toThrow();
    await db.prepare("ALTER TABLE cron_history_away RENAME TO cron_history").run();
    expect(fetcher).not.toHaveBeenCalled();
    expect(await stored(id)).toMatchObject({ next_run_at: "2026-06-15T10:20:00.000Z" });
    expect(await service().triggerDueSchedules(NOW)).toHaveLength(1);
  });

  test("a slot of cron-alarms 1 that the expression does not name moves on without a run", async () => {
    const id = await schedule("0 9 * * *", "2026-06-15T10:00:00.000Z");
    expect(await service().triggerDueSchedules(NOW)).toEqual([]);
    expect(await stored(id)).toEqual({ next_run_at: "2026-06-16T09:00:00.000Z", active: 1 });
    expect(fetcher).not.toHaveBeenCalled();
  });

  test("a stored date that never comes is switched off and does not break the run", async () => {
    const bad = await schedule("0 0 1 1 *", "2026-06-15T10:00:00.000Z");
    await db.prepare("UPDATE cron_schedules SET cron_expression = '0 0 31 2 *' WHERE id = ?").bind(bad).run();
    await schedule("*/5 * * * *", "2026-06-15T10:20:00.000Z");
    expect(await service().triggerDueSchedules(NOW)).toHaveLength(1);
    expect(await stored(bad)).toMatchObject({ active: 0 });
  });

  test("many old rows are moved a few at a time, and none of them runs meanwhile", async () => {
    for (let i = 0; i < MOVES_PER_RUN + 3; i += 1) await schedule("0 9 * * *", "2026-02-01T09:00:00.000Z");
    const overdue = async () =>
      (await db.prepare("SELECT COUNT(*) AS n FROM cron_schedules WHERE next_run_at < ?").bind(NOW.toISOString()).first<{ n: number }>())!.n;
    await service().triggerDueSchedules(NOW, undefined, FIRES_FROM);
    expect(await overdue()).toBe(3);
    await service().triggerDueSchedules(NOW, undefined, FIRES_FROM);
    expect(await overdue()).toBe(0);
    expect(fetcher).not.toHaveBeenCalled();
  });

  test("a schedule that is switched on again waits for its next time; one that is on already keeps its own", async () => {
    const service = new CronService(db);
    const made = await service.createSchedule(WS, "0 9 * * *", { targetUrl: "https://hook.example" });
    if (!made.ok) throw new Error("not created");
    const id = made.schedule.id;
    const due = (at: string) => db.prepare("UPDATE cron_schedules SET next_run_at = ? WHERE id = ?").bind(at, id).run();
    const nextRun = async () => (await db.prepare("SELECT next_run_at AS at FROM cron_schedules WHERE id = ?").bind(id).first<{ at: string }>())!.at;
    await due("2026-01-05T09:00:00.000Z");
    await service.toggleSchedule(WS, id, true);
    expect(await nextRun()).toBe("2026-01-05T09:00:00.000Z");
    await service.toggleSchedule(WS, id, false);
    await service.toggleSchedule(WS, id, true);
    expect(Date.parse(await nextRun())).toBeGreaterThan(Date.now());
    expect(await service.triggerDueSchedules(new Date())).toEqual([]);
  });

  test("the app's handler passes firesFrom on", async () => {
    const id = await schedule("0 9 * * *", "2026-02-01T09:00:00.000Z");
    const row = { id, workspace_id: WS, brick_id: "cron-alarms", schedule_id: id, cron_expression: "0 9 * * *", payload_json: "{}", next_run_at: "x" };
    expect(await runScheduledCronAlarms({ controller: { scheduledTime: NOW.getTime() }, env: { DB: db }, dueRows: [row], firesFrom: FIRES_FROM })).toEqual([]);
    expect(await stored(id)).toMatchObject({ next_run_at: "2026-06-16T09:00:00.000Z" });
  });
});

describe("creating a schedule", () => {
  const post = (body: object) => {
    const app = createScheduleRoutes();
    return app.request("/schedules", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, { DB: db });
  };
  test("a date that does not exist is refused", async () => {
    const made = await new CronService(db).createSchedule(WS, "0 0 31 2 *", { targetUrl: "https://example.com/hook" });
    expect(made).toEqual({ ok: false, error: "This cron expression names a date that does not exist", code: 400 });
    expect((await post({ cronExpression: "0 9 * * *", targetUrl: "https://example.com/hook" })).status).toBe(401);
  });
});
