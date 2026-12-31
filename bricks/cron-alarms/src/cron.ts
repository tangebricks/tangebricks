import { createPublicUrlFetch, isEgressForbiddenError, scoped, systemScope, type D1Like, type HostResolver, type PublicUrlFetcher } from "@tangebricks/sdk";

/**
 * The most runs one schedule may replay in one tick under catchUp "all" (story 0.21, threat model B16): one schedule
 * can never fan out more than this, whatever its stored max_catch_up says.
 */
export const MAX_CATCH_UP = 10;
/** The most schedules one run moves on without running them. */
export const MOVES_PER_RUN = 10;

export interface ScheduleRecord {
  id: string;
  workspace_id: string;
  target_workflow_id: string | null;
  target_url: string | null;
  cron_expression: string;
  timezone: string;
  active: boolean;
  next_run_at: string;
  last_run_at: string | null;
  created_at: string;
  catch_up: "skip" | "once" | "all";
  max_catch_up: number;
}

export interface HistoryRecord {
  id: string;
  schedule_id: string;
  workspace_id: string;
  scheduled_time: string;
  actual_start_time: string;
  duration_ms: number;
  status: "success" | "failure" | "missed";
  response_summary: string | null;
}

export type Fetcher = (url: string | URL, init?: RequestInit) => Promise<Response>;

interface DueRow {
  id: string;
  workspace_id: string;
  target_workflow_id: string | null;
  target_url: string | null;
  cron_expression: string;
  timezone: string;
  next_run_at: string;
  catch_up?: "skip" | "once" | "all";
  max_catch_up?: number;
}

/**
 * Validates a standard 5-part cron expression: (minute hour day-of-month month day-of-week).
 */
export function validateCron(expression: string): boolean {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) return false;

  const patterns = [
    /^(\*|([0-9]|[1-5][0-9])|\*\/([1-9]|[1-5][0-9])|([0-9]|[1-5][0-9])-([0-9]|[1-5][0-9]))$/, // minute 0-59
    /^(\*|([0-9]|1[0-9]|2[0-3])|\*\/([1-9]|1[0-9]|2[0-3])|([0-9]|1[0-9]|2[0-3])-([0-9]|1[0-9]|2[0-3]))$/, // hour 0-23
    /^(\*|([1-9]|[12][0-9]|3[01])|\*\/([1-9]|[12][0-9]|3[01])|([1-9]|[12][0-9]|3[01])-([1-9]|[12][0-9]|3[01]))$/, // day 1-31
    /^(\*|([1-9]|1[0-2])|\*\/([1-9]|1[0-2])|([1-9]|1[0-2])-([1-9]|1[0-2]))$/, // month 1-12
    /^(\*|[0-6]|\*\/[1-6]|[0-6]-[0-6])$/, // day of week 0-6
  ];

  return parts.every((p, idx) => patterns[idx]?.test(p) === true);
}

/** The lowest and highest value of each field: minute, hour, day of month, month, day of week (0 is Sunday). */
const FIELD_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 6],
];
/** 29 February on a given weekday comes back within 40 years, also across a year like 2100 that has none. */
const SEARCH_YEARS = 40;

interface CronFields {
  minute: ReadonlySet<number>;
  hour: ReadonlySet<number>;
  day: ReadonlySet<number>;
  month: ReadonlySet<number>;
  weekday: ReadonlySet<number>;
  /** As in standard cron: when both day fields are restricted, a day that fits either of them counts. */
  eitherDay: boolean;
}

function parseCron(expression: string): CronFields {
  if (!validateCron(expression)) throw new Error(`Invalid cron expression: ${expression}`);
  const parts = expression.trim().split(/\s+/);
  const values = FIELD_RANGES.map(([min, max], i) => {
    const part = parts[i]!;
    const all = Array.from({ length: max - min + 1 }, (_, n) => min + n);
    if (part === "*") return new Set(all);
    if (part.startsWith("*/")) return new Set(all.filter((n) => (n - min) % Number(part.slice(2)) === 0));
    const [from, to] = part.split("-").map(Number) as [number, number | undefined];
    if (to === undefined) return new Set([from]);
    // A range that ends before it starts goes round: 22-2 is 22, 23, 0, 1, 2.
    return new Set(all.filter((n) => (from <= to ? n >= from && n <= to : n >= from || n <= to)));
  });
  const [minute, hour, day, month, weekday] = values as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
  return { minute, hour, day, month, weekday, eitherDay: !parts[2]!.startsWith("*") && !parts[4]!.startsWith("*") };
}

function dayFits(f: CronFields, at: Date): boolean {
  if (!f.month.has(at.getUTCMonth() + 1)) return false;
  const day = f.day.has(at.getUTCDate());
  const weekday = f.weekday.has(at.getUTCDay());
  return f.eitherDay ? day || weekday : day && weekday;
}

/** True when `at` is a minute the expression names, in UTC. */
export function matchesCron(expression: string, at: Date): boolean {
  const f = parseCron(expression);
  return dayFits(f, at) && f.hour.has(at.getUTCHours()) && f.minute.has(at.getUTCMinutes());
}

/** The first minute after `fromDate` that a five-field cron expression names, in UTC; null when there is none (31 February). */
export function nextRunOrNull(expression: string, fromDate = new Date()): Date | null {
  const f = parseCron(expression);
  const next = new Date(fromDate.getTime() + 60_000);
  next.setUTCSeconds(0, 0);
  const lastYear = next.getUTCFullYear() + SEARCH_YEARS;
  while (next.getUTCFullYear() <= lastYear) {
    if (!f.month.has(next.getUTCMonth() + 1)) {
      next.setUTCMonth(next.getUTCMonth() + 1, 1);
      next.setUTCHours(0, 0);
    } else if (!dayFits(f, next)) {
      next.setUTCDate(next.getUTCDate() + 1);
      next.setUTCHours(0, 0);
    } else if (!f.hour.has(next.getUTCHours())) next.setUTCHours(next.getUTCHours() + 1, 0);
    else if (!f.minute.has(next.getUTCMinutes())) next.setUTCMinutes(next.getUTCMinutes() + 1);
    else return next;
  }
  return null;
}

/** Computes the next run date for a five-field cron expression from a base date, in UTC. Throws when it never runs. */
export function computeNextRun(expression: string, fromDate = new Date()): Date {
  const next = nextRunOrNull(expression, fromDate);
  if (!next) throw new Error(`The cron expression never runs: ${expression}`);
  return next;
}

export interface CronServiceOptions {
  /** Host resolver for the SSRF guard; tests inject one to stay offline. Defaults to DNS-over-HTTPS. */
  resolveHost?: HostResolver | null;
  /**
   * Workflow binding names a schedule may start (story 0.20, B13). When set it wins over the
   * `CRON_WORKFLOW_TARGETS` env var; when neither is set no Workflow target is allowed.
   */
  allowedWorkflowTargets?: string[];
}

/** Env var the app sets to the comma-separated Workflow binding names cron-alarms may start. */
export const CRON_WORKFLOW_TARGETS_ENV = "CRON_WORKFLOW_TARGETS";

/** Parses a comma-separated allowlist: entries trimmed, empty entries ignored. Anything else is an empty list. */
export function parseWorkflowTargets(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  return raw
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
}

/**
 * The Workflow instance id of a schedule's slot: the same slot gives the same id, so Cloudflare refuses to start it twice.
 * An id has at most 100 characters of `^[a-zA-Z0-9_][a-zA-Z0-9-_]*$`
 * (https://developers.cloudflare.com/workflows/reference/limits/), so the time has no ":" or ".". This one has 57.
 */
function workflowInstanceId(scheduleId: string, slotIso: string): string {
  return `${scheduleId}-${slotIso.replace(/[^0-9TZ]/g, "")}`;
}

export class CronService {
  /** URL targets are tenant-supplied, so every call goes through the public-URL guard (no internal addresses). */
  private readonly customFetch: PublicUrlFetcher;
  /** Workflow binding names this service may start; empty means none (fail closed). */
  private readonly allowedWorkflowTargets: ReadonlySet<string>;
  private readonly db: D1Like;
  private readonly maxSchedules: number;
  private readonly envBindings: Record<string, unknown> | undefined;

  constructor(db: D1Like, maxSchedules = 50, envBindings?: Record<string, unknown>, fetcher?: Fetcher, options: CronServiceOptions = {}) {
    this.db = db;
    this.maxSchedules = maxSchedules;
    this.envBindings = envBindings;
    const base: Fetcher = fetcher ?? (envBindings?.["fetch"] as Fetcher | undefined) ?? ((url, init) => globalThis.fetch(url, init));
    this.customFetch = createPublicUrlFetch((url, init) => base(url, init), options.resolveHost !== undefined ? { resolveHost: options.resolveHost } : {});
    this.allowedWorkflowTargets = new Set(options.allowedWorkflowTargets ?? parseWorkflowTargets(envBindings?.[CRON_WORKFLOW_TARGETS_ENV]));
  }

  /** True when `name` is on the app's Workflow target allowlist. */
  isWorkflowTargetAllowed(name: string): boolean {
    return this.allowedWorkflowTargets.has(name);
  }

  /**
   * Registers a new recurring schedule.
   */
  async createSchedule(
    workspaceId: string,
    cronExpressionRaw: string,
    options: {
      targetWorkflowId?: string;
      targetUrl?: string;
      timezone?: string;
      catchUp?: "skip" | "once" | "all";
      maxCatchUp?: number;
    } = {},
  ): Promise<{ ok: true; schedule: ScheduleRecord } | { ok: false; error: string; code: number; errorCode?: string }> {
    const cron = cronExpressionRaw.trim();
    if (!validateCron(cron)) {
      return { ok: false, error: "Invalid cron expression format (expected 5 fields)", code: 400 };
    }

    if (!options.targetWorkflowId && !options.targetUrl) {
      return { ok: false, error: "Must specify either targetWorkflowId or targetUrl", code: 400 };
    }

    // Story 0.20 (B13): only Workflow bindings the app allowlists may be scheduled; any other name is refused.
    if (options.targetWorkflowId && !this.isWorkflowTargetAllowed(options.targetWorkflowId)) {
      return {
        ok: false,
        error: `Workflow target ${options.targetWorkflowId} is not allowed (not in ${CRON_WORKFLOW_TARGETS_ENV})`,
        code: 400,
        errorCode: "WORKFLOW_TARGET_NOT_ALLOWED",
      };
    }

    const s = scoped(this.db, workspaceId);

    interface CountRow {
      cnt: number;
    }
    const count = await s.raw("SELECT count(*) as cnt FROM cron_schedules WHERE workspace_id = ?", [workspaceId]).first<CountRow>();

    if ((count?.cnt ?? 0) >= this.maxSchedules) {
      return { ok: false, error: `Workspace schedule limit (${this.maxSchedules}) reached`, code: 403 };
    }

    const nextRun = nextRunOrNull(cron);
    if (!nextRun) return { ok: false, error: "This cron expression names a date that does not exist", code: 400 };
    const id = `cron_${crypto.randomUUID().replace(/-/g, "")}`;
    const now = new Date().toISOString();
    const catchUp = options.catchUp ?? "once";
    const maxCatchUp = Math.min(options.maxCatchUp ?? MAX_CATCH_UP, MAX_CATCH_UP);

    try {
      await s.insert("cron_schedules", {
        id,
        target_workflow_id: options.targetWorkflowId || null,
        target_url: options.targetUrl || null,
        cron_expression: cron,
        timezone: options.timezone || "UTC",
        active: 1,
        next_run_at: nextRun.toISOString(),
        created_at: now,
        catch_up: catchUp,
        max_catch_up: maxCatchUp,
      });
    } catch {
      // Fallback for tests running prior to 0002_catch_up migration
      await s.insert("cron_schedules", {
        id,
        target_workflow_id: options.targetWorkflowId || null,
        target_url: options.targetUrl || null,
        cron_expression: cron,
        timezone: options.timezone || "UTC",
        active: 1,
        next_run_at: nextRun.toISOString(),
        created_at: now,
      });
    }

    try {
      await this.db
        .prepare(
          `
        INSERT INTO px_schedules (id, workspace_id, brick_id, schedule_id, cron_expression, payload_json, active, next_run_at, created_at)
        VALUES (?, ?, 'cron-alarms', ?, ?, ?, 1, ?, ?)
      `,
        )
        .bind(
          id,
          workspaceId,
          id,
          cron,
          JSON.stringify({
            targetWorkflowId: options.targetWorkflowId || null,
            targetUrl: options.targetUrl || null,
            timezone: options.timezone || "UTC",
            catchUp,
            maxCatchUp,
          }),
          nextRun.toISOString(),
          now,
        )
        .run();
    } catch {
      // Standalone unit tests may run without the shell px_schedules table.
    }

    return {
      ok: true,
      schedule: {
        id,
        workspace_id: workspaceId,
        target_workflow_id: options.targetWorkflowId || null,
        target_url: options.targetUrl || null,
        cron_expression: cron,
        timezone: options.timezone || "UTC",
        active: true,
        next_run_at: nextRun.toISOString(),
        last_run_at: null,
        created_at: now,
        catch_up: catchUp,
        max_catch_up: maxCatchUp,
      },
    };
  }

  /**
   * Retrieves a schedule by ID scoped to workspace.
   */
  async getSchedule(workspaceId: string, scheduleId: string): Promise<ScheduleRecord | null> {
    interface Row {
      id: string;
      workspace_id: string;
      target_workflow_id: string | null;
      target_url: string | null;
      cron_expression: string;
      timezone: string;
      active: number;
      next_run_at: string;
      last_run_at: string | null;
      created_at: string;
      catch_up?: "skip" | "once" | "all";
      max_catch_up?: number;
    }

    const s = scoped(this.db, workspaceId);
    const row = await s.first<Row>("cron_schedules", "id = ?", [scheduleId]);

    if (!row) return null;
    return {
      ...row,
      active: row.active === 1,
      catch_up: row.catch_up ?? "once",
      max_catch_up: row.max_catch_up ?? 10,
    };
  }

  /**
   * Lists schedules in a workspace.
   */
  async listSchedules(workspaceId: string): Promise<ScheduleRecord[]> {
    interface Row {
      id: string;
      workspace_id: string;
      target_workflow_id: string | null;
      target_url: string | null;
      cron_expression: string;
      timezone: string;
      active: number;
      next_run_at: string;
      last_run_at: string | null;
      created_at: string;
      catch_up?: "skip" | "once" | "all";
      max_catch_up?: number;
    }

    const s = scoped(this.db, workspaceId);
    const rows = await s.select<Row>("cron_schedules", undefined, [], {
      orderBy: "created_at DESC",
    });

    return rows.map((r) => ({
      ...r,
      active: r.active === 1,
      catch_up: r.catch_up ?? "once",
      max_catch_up: r.max_catch_up ?? 10,
    }));
  }

  /**
   * Toggles active state of a schedule.
   */
  async toggleSchedule(workspaceId: string, scheduleId: string, active: boolean): Promise<boolean> {
    const s = scoped(this.db, workspaceId);
    // Switched on again it waits for its next time: what came while it was off is not run.
    const paused = active ? await s.first<{ cron_expression: string }>("cron_schedules", "id = ? AND active = 0", [scheduleId]) : null;
    const next = paused ? nextRunOrNull(paused.cron_expression, new Date())?.toISOString() : undefined;
    const res = await s.update("cron_schedules", { active: active ? 1 : 0, ...(next ? { next_run_at: next } : {}) }, "id = ?", [scheduleId]);
    const changed = (res.meta?.changes ?? 0) > 0;
    if (changed) {
      try {
        await this.db
          .prepare("UPDATE px_schedules SET active = ?, next_run_at = COALESCE(?, next_run_at) WHERE id = ? AND workspace_id = ?")
          .bind(active ? 1 : 0, next ?? null, scheduleId, workspaceId)
          .run();
      } catch {
        // Standalone unit tests may run without px_schedules.
      }
    }
    return changed;
  }

  /**
   * Deletes a schedule.
   */
  async deleteSchedule(workspaceId: string, scheduleId: string): Promise<boolean> {
    const s = scoped(this.db, workspaceId);
    const res = await s.delete("cron_schedules", "id = ?", [scheduleId]);
    const changed = (res.meta?.changes ?? 0) > 0;
    if (changed) {
      try {
        await this.db.prepare("DELETE FROM px_schedules WHERE id = ? AND workspace_id = ?").bind(scheduleId, workspaceId).run();
      } catch {
        // Standalone unit tests may run without px_schedules.
      }
    }
    return changed;
  }

  /**
   * Invokes schedule target (Workflow instance or HTTP URL) and writes history record.
   */
  private async invokeTargetAndRecord(sched: DueRow, slotIso: string, nowIso: string): Promise<HistoryRecord> {
    const startTime = Date.now();
    const histId = `crh_${crypto.randomUUID().replace(/-/g, "")}`;
    const dedupeId = `cron:${sched.id}:${slotIso}`;
    let outcomeStatus: "success" | "failure" = "success";
    let summary: string | null = null;
    let urlTarget = false;

    try {
      if (sched.target_workflow_id && !this.isWorkflowTargetAllowed(sched.target_workflow_id)) {
        // Story 0.20 (B13): re-checked at fire time, since the allowlist may have changed since the schedule was made.
        // The name is never looked up in env, and there is no fallback runner.
        outcomeStatus = "failure";
        summary = `NOT_ALLOWED: workflow target ${sched.target_workflow_id} is not in ${CRON_WORKFLOW_TARGETS_ENV}; not triggered`;
      } else if (sched.target_workflow_id) {
        const workflowBinding = this.envBindings?.[sched.target_workflow_id] as
          { create(options: { id: string; params: unknown }): Promise<unknown> } | undefined;

        if (workflowBinding && typeof workflowBinding.create === "function") {
          const instanceId = workflowInstanceId(sched.id, slotIso);
          await workflowBinding.create({
            id: instanceId,
            params: {
              scheduleId: sched.id,
              workspaceId: sched.workspace_id,
              workflowId: sched.target_workflow_id,
              scheduledTime: slotIso,
            },
          });
          summary = `Triggered workflow ${sched.target_workflow_id} (id: ${instanceId})`;
        } else {
          // Story 0.9 (B14): nothing was triggered, so the run is a failure, not a success.
          outcomeStatus = "failure";
          summary = `NOT_CONFIGURED: no workflow binding for ${sched.target_workflow_id}; the workflow was not triggered`;
        }
      } else if (sched.target_url) {
        urlTarget = true;
        const res = await this.customFetch(sched.target_url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": dedupeId,
          },
          body: JSON.stringify({
            scheduleId: sched.id,
            workspaceId: sched.workspace_id,
            scheduledTime: slotIso,
          }),
        });
        try {
          await res.body?.cancel();
        } catch {
          // ignore: upstream content is never recorded
        }
        if (!res.ok) {
          outcomeStatus = "failure";
          // Status only: upstream status text / body is tenant-readable history and is never stored.
          summary = `HTTP ${res.status}`;
        } else {
          summary = `Called URL ${sched.target_url} (id: ${dedupeId})`;
        }
      }
    } catch (err) {
      outcomeStatus = "failure";
      if (isEgressForbiddenError(err)) {
        summary = err.message;
      } else if (urlTarget) {
        // Network errors from a tenant URL can echo internal details; record a fixed code instead.
        summary = "FETCH_FAILED";
      } else {
        summary = err instanceof Error ? err.message : String(err);
      }
    }

    if (summary && summary.length > 2048) {
      summary = summary.slice(0, 2045) + "...";
    }

    const dur = Math.max(0, Date.now() - startTime);
    const histRecord: HistoryRecord = {
      id: histId,
      schedule_id: sched.id,
      workspace_id: sched.workspace_id,
      scheduled_time: slotIso,
      actual_start_time: nowIso,
      duration_ms: dur,
      status: outcomeStatus,
      response_summary: summary,
    };

    const sys = systemScope(this.db, "platform cron runner across all workspaces");
    await sys.insert("cron_history", {
      id: histId,
      schedule_id: sched.id,
      workspace_id: sched.workspace_id,
      scheduled_time: slotIso,
      actual_start_time: nowIso,
      duration_ms: dur,
      status: outcomeStatus,
      response_summary: summary,
    });

    return histRecord;
  }

  /** Moves a schedule to `next` and runs nothing. One that has no next slot (31 February) is switched off. */
  private async moveWithoutRunning(sched: DueRow, next: Date | null, nowIso: string): Promise<void> {
    const to = next?.toISOString() ?? sched.next_run_at;
    const active = next ? 1 : 0;
    await this.db
      .prepare("UPDATE cron_schedules SET next_run_at = ?, active = ? WHERE id = ? AND workspace_id = ? AND next_run_at = ? AND active = 1")
      .bind(to, active, sched.id, sched.workspace_id, sched.next_run_at)
      .run();
    try {
      await this.db
        .prepare("UPDATE px_schedules SET next_run_at = ?, active = ?, last_run_at = ? WHERE id = ? AND workspace_id = ?")
        .bind(to, active, nowIso, sched.id, sched.workspace_id)
        .run();
    } catch {
      // Standalone unit tests may run without px_schedules.
    }
  }

  /**
   * Triggers due schedules atomically, records execution history, and advances next_run_at. A slot before `firesFrom` (the
   * app was not running its jobs then), and one that the expression does not name (cron-alarms 1 read only the minute), is
   * not run: the schedule moves to its next slot, whatever its catch-up policy.
   */
  async triggerDueSchedules(now = new Date(), allowedIds?: string[], firesFrom?: string): Promise<HistoryRecord[]> {
    const sys = systemScope(this.db, "platform cron runner across all workspaces");
    const nowIso = now.toISOString();

    // Query due active schedules. Even when allowedIds is specified, next_run_at MUST be due.
    let candidates: DueRow[];
    try {
      candidates = (
        await sys
          .raw(
            "SELECT id, workspace_id, target_workflow_id, target_url, cron_expression, timezone, next_run_at, catch_up, max_catch_up FROM cron_schedules WHERE active = 1 AND datetime(next_run_at) <= datetime(?) ORDER BY datetime(next_run_at) ASC",
            [nowIso],
          )
          .all<DueRow>()
      ).results;
    } catch {
      // Fallback for schemas without catch_up columns
      candidates = (
        await sys
          .raw(
            "SELECT id, workspace_id, target_workflow_id, target_url, cron_expression, timezone, next_run_at FROM cron_schedules WHERE active = 1 AND datetime(next_run_at) <= datetime(?) ORDER BY datetime(next_run_at) ASC",
            [nowIso],
          )
          .all<DueRow>()
      ).results;
    }

    if (allowedIds !== undefined) {
      candidates = candidates.filter((r) => allowedIds.includes(r.id));
    }

    const history: HistoryRecord[] = [];
    let moved = 0;

    for (const sched of candidates) {
      const policy = sched.catch_up ?? "once";
      // Rows written before the cap may hold more; they are clamped here.
      const maxCatchUp = Math.min(sched.max_catch_up ?? MAX_CATCH_UP, MAX_CATCH_UP);
      const scheduledTime = new Date(sched.next_run_at);
      const next = nextRunOrNull(sched.cron_expression, now);

      if (!next || (firesFrom !== undefined && scheduledTime.getTime() < Date.parse(firesFrom)) || !matchesCron(sched.cron_expression, scheduledTime)) {
        // The rest stays due for the next run, a minute later: D1 allows a Worker on the Free plan 50 queries a run.
        if (moved < MOVES_PER_RUN) await this.moveWithoutRunning(sched, next, nowIso);
        moved += 1;
        continue;
      }

      // Check if this run is overdue (missed at least one whole interval)
      const nextSlotAfterDue = computeNextRun(sched.cron_expression, scheduledTime);
      const isMissed = nextSlotAfterDue.getTime() <= now.getTime();

      if (policy === "skip" && isMissed) {
        // Policy 'skip': skip overdue slots, advance to future next_run_at, record 'missed' history
        const nextFutureRun = computeNextRun(sched.cron_expression, now);
        const claimRes = (
          await sys
            .raw(
              `UPDATE cron_schedules
            SET next_run_at = ?, last_run_at = ?
            WHERE id = ? AND next_run_at = ? AND active = 1
            RETURNING id`,
              [nextFutureRun.toISOString(), nowIso, sched.id, sched.next_run_at],
            )
            .all<{ id: string }>()
        ).results;

        if (!claimRes || claimRes.length === 0) {
          continue; // Claimed concurrently by another invocation
        }

        try {
          await this.db
            .prepare("UPDATE px_schedules SET next_run_at = ?, last_run_at = ? WHERE id = ?")
            .bind(nextFutureRun.toISOString(), nowIso, sched.id)
            .run();
        } catch {}

        const histId = `crh_${crypto.randomUUID().replace(/-/g, "")}`;
        const missedRecord: HistoryRecord = {
          id: histId,
          schedule_id: sched.id,
          workspace_id: sched.workspace_id,
          scheduled_time: sched.next_run_at,
          actual_start_time: nowIso,
          duration_ms: 0,
          status: "missed",
          response_summary: "Missed run skipped per catchUp policy",
        };

        await sys.insert("cron_history", {
          id: histId,
          schedule_id: sched.id,
          workspace_id: sched.workspace_id,
          scheduled_time: sched.next_run_at,
          actual_start_time: nowIso,
          duration_ms: 0,
          status: "missed",
          response_summary: missedRecord.response_summary,
        });

        history.push(missedRecord);
        continue;
      }

      if (policy === "all") {
        // Policy 'all': replay missed slots up to maxCatchUp
        let currentSlot = new Date(sched.next_run_at);
        let runCount = 0;

        while (currentSlot.getTime() <= now.getTime() && runCount < maxCatchUp) {
          const isLastRun = runCount + 1 >= maxCatchUp;
          const nextSlot = computeNextRun(sched.cron_expression, currentSlot);
          const advanceTo = isLastRun && nextSlot.getTime() <= now.getTime() ? computeNextRun(sched.cron_expression, now) : nextSlot;

          const claimRes = (
            await sys
              .raw(
                `UPDATE cron_schedules
              SET next_run_at = ?, last_run_at = ?
              WHERE id = ? AND next_run_at = ? AND active = 1
              RETURNING id`,
                [advanceTo.toISOString(), nowIso, sched.id, currentSlot.toISOString()],
              )
              .all<{ id: string }>()
          ).results;

          if (!claimRes || claimRes.length === 0) {
            break; // Another worker claimed this slot
          }

          try {
            await this.db
              .prepare("UPDATE px_schedules SET next_run_at = ?, last_run_at = ? WHERE id = ?")
              .bind(advanceTo.toISOString(), nowIso, sched.id)
              .run();
          } catch {}

          const record = await this.invokeTargetAndRecord(sched, currentSlot.toISOString(), nowIso);
          history.push(record);

          runCount++;
          currentSlot = advanceTo;
        }

        continue;
      }

      // Default policy 'once': advance next_run_at to future, invoke exactly once
      const nextRun = computeNextRun(sched.cron_expression, now);
      const claimRes = (
        await sys
          .raw(
            `UPDATE cron_schedules
          SET next_run_at = ?, last_run_at = ?
          WHERE id = ? AND next_run_at = ? AND active = 1
          RETURNING id`,
            [nextRun.toISOString(), nowIso, sched.id, sched.next_run_at],
          )
          .all<{ id: string }>()
      ).results;

      if (!claimRes || claimRes.length === 0) {
        continue; // Claimed concurrently by another invocation
      }

      try {
        await this.db.prepare("UPDATE px_schedules SET next_run_at = ?, last_run_at = ? WHERE id = ?").bind(nextRun.toISOString(), nowIso, sched.id).run();
      } catch {}

      const record = await this.invokeTargetAndRecord(sched, sched.next_run_at, nowIso);
      history.push(record);
    }

    return history;
  }

  /**
   * Retrieves execution history for a schedule.
   */
  async getHistory(workspaceId: string, scheduleId?: string, limit = 50): Promise<HistoryRecord[]> {
    const s = scoped(this.db, workspaceId);
    if (scheduleId) {
      return s.select<HistoryRecord>("cron_history", "schedule_id = ?", [scheduleId], { orderBy: "actual_start_time DESC", limit });
    }

    return s.select<HistoryRecord>("cron_history", undefined, [], { orderBy: "actual_start_time DESC", limit });
  }
}

export interface ScheduledCronContext {
  controller?: { scheduledTime?: number; cron?: string };
  /** `CRON_WORKFLOW_TARGETS`: comma-separated Workflow binding names a schedule may start (story 0.20). */
  env: { DB: D1Like; CRON_WORKFLOW_TARGETS?: string; [key: string]: unknown };
  ctx?: unknown;
  dueRows?: Array<{
    id: string;
    workspace_id: string;
    brick_id: string;
    schedule_id: string;
    cron_expression: string;
    payload_json: string;
    next_run_at: string;
  }>;
  /** ISO time: a slot before it is not run (the app slept then). Given by the assembled app. */
  firesFrom?: string;
}

export async function runScheduledCronAlarms(context: ScheduledCronContext): Promise<HistoryRecord[]> {
  const now = new Date(context.controller?.scheduledTime ?? Date.now());
  const service = new CronService(context.env.DB, 50, context.env);
  if (context.dueRows !== undefined) {
    if (context.dueRows.length === 0) return [];
    return service.triggerDueSchedules(
      now,
      context.dueRows.map((r) => r.schedule_id || r.id),
      context.firesFrom,
    );
  }
  return service.triggerDueSchedules(now, undefined, context.firesFrom);
}
