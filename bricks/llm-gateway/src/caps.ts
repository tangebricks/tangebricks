import type { D1Like } from "@tangebricks/sdk";

/**
 * Story 3.5: hard daily caps on model calls, so the account the app runs on can never run up a large bill.
 *
 * Two counters per UTC day, in the global table `ai_daily_call_counters` (migration 0003): one for the whole app
 * (`global`) and one per workspace (`ws:<workspace id>`). "Global" means per app database: each deployed environment
 * (preview, production) has its own D1, so its own global cap. A call takes one slot from each BEFORE the model is called.
 * Taking a slot is one conditional upsert, `calls = calls + 1 WHERE calls < cap`, which SQLite applies atomically, so
 * parallel calls can never push a counter past its cap. A call that is refused before it reaches the model (no credit,
 * a billing error) gives its slots back; a call that reached the model keeps them, even when the model failed, because
 * the account may have paid for it.
 *
 * Fail closed: an error while reading or taking a slot refuses the call. A cap of 0 refuses every call without touching
 * the database.
 *
 * Story 6.9: a third counter, `unpaid`, is shared by every workspace that has never paid (see the gateway's paid
 * lookup). A call from such a workspace takes a slot from it as well, between its workspace slot and the app slot, so
 * free workspaces together can never use more than `unpaidDailyCallCap` of the day's calls, and a paid workspace (which
 * never touches it) is held back only by the app-wide cap.
 */

/** Default model calls per UTC day for the whole app. */
export const DEFAULT_DAILY_CALL_CAP = 200;
/** Default model calls per UTC day for one workspace. */
export const DEFAULT_WORKSPACE_DAILY_CALL_CAP = 50;
/** The largest cap a setting may hold. */
export const MAX_DAILY_CALL_CAP = 5_000;

/** Story 6.9: the setting value that means "the default share": 20% of dailyCallCap (see defaultUnpaidCallCap). */
export const UNPAID_CAP_AUTO = -1;

export const GLOBAL_SCOPE = "global";
/** Story 6.9: the counter shared by every workspace that has never paid. */
export const UNPAID_SCOPE = "unpaid";
export const workspaceScope = (workspaceId: string) => `ws:${workspaceId}`;

/** The UTC day a call is counted in, YYYY-MM-DD. */
export function utcDay(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** Checks a cap setting: a whole number from 0 to MAX_DAILY_CALL_CAP. */
export function checkCap(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > MAX_DAILY_CALL_CAP) {
    throw new Error(`llm-gateway: ${what} must be a whole number from 0 to ${MAX_DAILY_CALL_CAP}`);
  }
  return value;
}

/**
 * Story 6.9: the default unpaid pool, 20% of the app's cap rounded down, at least 1, and 0 when the app's cap is 0.
 */
export function defaultUnpaidCallCap(dailyCallCap: number): number {
  return dailyCallCap === 0 ? 0 : Math.max(1, Math.floor(dailyCallCap / 5));
}

let warnedUnpaidClamped = false;

/**
 * Story 6.9: checks the `unpaidDailyCallCap` setting against the app's cap. Absent or UNPAID_CAP_AUTO (-1) is the default
 * share; anything else is checked like the other caps (a whole number from 0 to MAX_DAILY_CALL_CAP, or it throws).
 * Review L1: a value above `dailyCallCap` is clamped to it, with a warning once per isolate, rather than stopping the
 * Worker at start (the assembler cannot compare two settings, so such a value reaches a deployed app).
 */
export function checkUnpaidCap(value: unknown, dailyCallCap: number): number {
  if (value === undefined || value === UNPAID_CAP_AUTO) return defaultUnpaidCallCap(dailyCallCap);
  const cap = checkCap(value, "unpaidDailyCallCap");
  if (cap <= dailyCallCap) return cap;
  if (!warnedUnpaidClamped) {
    warnedUnpaidClamped = true;
    console.warn(`llm-gateway: unpaidDailyCallCap (${cap}) is more than dailyCallCap (${dailyCallCap}); using ${dailyCallCap} (no separate unpaid pool)`);
  }
  return dailyCallCap;
}

/** The caps a call is held to. `unpaid` is there only for a workspace that has never paid (story 6.9). */
export interface CallCaps {
  global: number;
  workspace: number;
  unpaid?: number;
}

export type SlotOutcome =
  | { ok: true; slot: CallSlot }
  | { ok: false; reason: "cap_reached"; scope: "global" | "workspace" | "unpaid"; /** The UTC day that is full. */ day: string }
  | { ok: false; reason: "error"; error: unknown };

/** The slots one call holds, so they can be given back with the same day they were taken on. */
export interface CallSlot {
  day: string;
  scopes: string[];
}

const TAKE_SLOT =
  "INSERT INTO ai_daily_call_counters (scope, day, calls) VALUES (?, ?, 1) " + "ON CONFLICT (scope, day) DO UPDATE SET calls = calls + 1 WHERE calls < ?";
const GIVE_BACK = "UPDATE ai_daily_call_counters SET calls = calls - 1 WHERE scope = ? AND day = ? AND calls > 0";

async function take(db: D1Like, scope: string, day: string, cap: number): Promise<boolean> {
  const res = await db.prepare(TAKE_SLOT).bind(scope, day, cap).run();
  return Number(res.meta?.changes ?? 0) === 1;
}

/**
 * Takes one slot from the workspace's and the app's counters for today. The workspace slot is taken first, so one
 * workspace at its cap never holds an app-wide slot, even for a moment; if the app's cap is reached, the workspace slot
 * is given back. Any storage error refuses the call (and gives back what was taken, best effort).
 *
 * Story 6.9: with `caps.unpaid` (a workspace that has never paid), a slot of the shared unpaid pool is taken after the
 * workspace slot and before the app slot, by the same rule: the unpaid pool full means no app slot is held, and the app
 * cap reached gives both earlier slots back.
 */
export async function takeCallSlot(db: D1Like, workspaceId: string, caps: CallCaps, now: Date = new Date()): Promise<SlotOutcome> {
  const day = utcDay(now);
  if (caps.global < 1) return { ok: false, reason: "cap_reached", scope: "global", day };
  if (caps.workspace < 1) return { ok: false, reason: "cap_reached", scope: "workspace", day };
  if (caps.unpaid !== undefined && caps.unpaid < 1) return { ok: false, reason: "cap_reached", scope: "unpaid", day };
  const taken: string[] = [];
  try {
    if (!(await take(db, workspaceScope(workspaceId), day, caps.workspace))) return { ok: false, reason: "cap_reached", scope: "workspace", day };
    taken.push(workspaceScope(workspaceId));
    if (caps.unpaid !== undefined) {
      if (!(await take(db, UNPAID_SCOPE, day, caps.unpaid))) {
        await giveBackCallSlot(db, { day, scopes: taken });
        return { ok: false, reason: "cap_reached", scope: "unpaid", day };
      }
      taken.push(UNPAID_SCOPE);
    }
    if (!(await take(db, GLOBAL_SCOPE, day, caps.global))) {
      await giveBackCallSlot(db, { day, scopes: taken });
      return { ok: false, reason: "cap_reached", scope: "global", day };
    }
    taken.push(GLOBAL_SCOPE);
    return { ok: true, slot: { day, scopes: taken } };
  } catch (error: unknown) {
    if (taken.length > 0) await giveBackCallSlot(db, { day, scopes: taken });
    return { ok: false, reason: "error", error };
  }
}

/**
 * Gives a call's slots back (the call never reached the model). Never throws: a slot that cannot be given back stays
 * counted, which only makes the cap stricter.
 */
export async function giveBackCallSlot(db: D1Like, slot: CallSlot): Promise<void> {
  for (const scope of slot.scopes) {
    try {
      await db.prepare(GIVE_BACK).bind(scope, slot.day).run();
    } catch (error: unknown) {
      console.error(
        `llm-gateway: giving back a daily call slot (${scope.startsWith("ws:") ? "workspace" : scope}) failed`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
}
