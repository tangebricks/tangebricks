import type { D1Like, D1Statement } from "@tangebricks/sdk";
import { GLOBAL_SCOPE, utcDay, workspaceScope } from "./caps.ts";

/**
 * Story 14.6 (issue #178): daily caps in money. The call caps (caps.ts) bound how many calls run; these bound what they
 * cost the account that pays the provider.
 *
 * Money is whole micro-units (millionths of the currency `modelPrices` is written in) and every cost is rounded up.
 *
 * - RESERVE, before every provider attempt: the most the attempt can cost is added to the app's and the workspace's
 *   counters for the UTC day, in one D1 batch. The batch first inserts the reservation row, only if every cap has room
 *   for the whole amount, and moves the counters only if that row exists. D1 runs batches one after another, so calls
 *   that start together can never pass a cap together.
 * - SETTLE, after it: one batch replaces the reserved amount by the actual cost and deletes the reservation row. Without
 *   the row it does nothing, so it happens once.
 * - An attempt that failed, timed out, was cut off or did not report its usage keeps its whole reservation: the account
 *   may have paid for it. Only a call that never reached a provider gives it back.
 *
 * Fail closed: a storage error, or a model with no price while a cap is set, refuses the call.
 */

/** The setting value that means "no money cap". */
export const NO_SPEND_CAP = -1;
/** The largest money cap, in micro-units (a million whole units). */
export const MAX_SPEND_CAP_MICRO = 1_000_000_000_000;
/** The near-cap alert fires when this share of a cap is spent or reserved. */
export const SPEND_ALERT_PERCENT = 80;

const TOKENS_PER_PRICE = 1_000_000;
// With prices of at most 9 digits, a cost at this many prompt and completion tokens is still a safe integer.
const MAX_COUNTED_TOKENS = 4_000_000;
const PRICE = /^\d{1,9}$/;
const PRICED_MODEL_ID = /^[A-Za-z0-9@][A-Za-z0-9@._/:-]{0,63}$/;
const PLAN_CAP = /^([a-z0-9][a-z0-9_.-]{0,63}):(\d{1,13})$/;

/** What a model costs the account: micro-units per million prompt tokens and per million completion tokens. */
export interface ModelPrice {
  promptMicroPerMillion: number;
  completionMicroPerMillion: number;
}

const entriesOf = (spec: string | undefined) =>
  (spec ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

/**
 * Parses the `modelPrices` setting: comma-separated `id:promptMicroPerMillion:completionMicroPerMillion`, read from the
 * right like `models`. A model listed twice gets the higher of its prices. Throws on anything else.
 */
export function parseModelPrices(spec: string | undefined): ReadonlyMap<string, ModelPrice> {
  const prices = new Map<string, ModelPrice>();
  for (const part of entriesOf(spec)) {
    const fields = part.split(":");
    const completion = fields.pop() ?? "";
    const prompt = fields.pop() ?? "";
    const id = fields.join(":");
    if (!PRICED_MODEL_ID.test(id) || !PRICE.test(prompt) || !PRICE.test(completion)) {
      throw new Error(`llm-gateway: modelPrices entry "${part}" must be id:promptMicroPerMillion:completionMicroPerMillion (whole numbers)`);
    }
    const earlier = prices.get(id);
    prices.set(id, {
      promptMicroPerMillion: Math.max(Number(prompt), earlier?.promptMicroPerMillion ?? 0),
      completionMicroPerMillion: Math.max(Number(completion), earlier?.completionMicroPerMillion ?? 0),
    });
  }
  return prices;
}

/** Parses the `planDailySpendCaps` setting: comma-separated `plan:capMicro`. A plan listed twice gets the lower cap. */
export function parsePlanSpendCaps(spec: string | undefined): ReadonlyMap<string, number> {
  const caps = new Map<string, number>();
  for (const part of entriesOf(spec)) {
    const match = PLAN_CAP.exec(part);
    if (!match) throw new Error(`llm-gateway: planDailySpendCaps entry "${part}" must be plan:capMicro (a whole number)`);
    const cap = checkSpendCap(Number(match[2]), `planDailySpendCaps "${match[1]}"`)!;
    caps.set(match[1]!, Math.min(cap, caps.get(match[1]!) ?? cap));
  }
  return caps;
}

/** Checks a money cap: absent or -1 is no cap (undefined), otherwise a whole number from 0 to MAX_SPEND_CAP_MICRO. */
export function checkSpendCap(value: unknown, what: string): number | undefined {
  if (value === undefined || value === NO_SPEND_CAP) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > MAX_SPEND_CAP_MICRO) {
    throw new Error(`llm-gateway: ${what} must be -1 (no cap) or a whole number of micro-units from 0 to ${MAX_SPEND_CAP_MICRO}`);
  }
  return value;
}

/** What a call costs in micro-units, rounded up. */
export function costInMicro(price: ModelPrice, promptTokens: number, completionTokens: number): number {
  const tokens = (n: number) => Math.min(MAX_COUNTED_TOKENS, Math.max(0, Math.ceil(n)));
  const scaled = tokens(promptTokens) * price.promptMicroPerMillion + tokens(completionTokens) * price.completionMicroPerMillion;
  // Integer arithmetic: a division in floating point could round a large cost down.
  const rest = scaled % TOKENS_PER_PRICE;
  return (scaled - rest) / TOKENS_PER_PRICE + (rest > 0 ? 1 : 0);
}

/** The start of the UTC day after `day`, when its counters stop applying. */
export function spendResetAt(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + 86_400_000).toISOString();
}

/**
 * How the gateway learns a workspace's plan: subscription-plans' `planLookup`, wired by the assembler (`$capability`).
 * null means no plan in force (no subscription yet, lapsed or canceled).
 */
export interface PlanLookup {
  currentPlanId(db: D1Like, workspaceId: string): Promise<string | null>;
}

/** The part of audit-trail's `auditRecorder` used for alerts (structurally typed, never imported). */
export interface SpendAuditRecorder {
  record(
    db: D1Like,
    workspaceId: string,
    entry: { actorId: string; actorType?: "user" | "system"; action: string; targetType: string; targetId: string; metadata?: Record<string, unknown> },
  ): Promise<unknown>;
}

export interface SpendOptions {
  /** The price table (see parseModelPrices). A model that is not in it is refused while any money cap is set. */
  modelPrices?: string;
  /** Micro-units per UTC day for the whole app; -1 or absent: no cap, 0: every call is refused. */
  dailySpendCapMicro?: number;
  /** Micro-units per UTC day for each workspace; -1 or absent: no cap, 0: every call is refused. */
  workspaceDailySpendCapMicro?: number;
  /** Micro-units per UTC day for a workspace on each plan (see parsePlanSpendCaps); it adds to the workspace cap. */
  planDailySpendCaps?: string;
  planLookup?: PlanLookup;
  /** The plan of a workspace with no plan in force: subscription-plans' `defaultTier`. */
  defaultPlan?: string;
  /** Alerts about a workspace's cap are also written to its audit log through this. */
  auditRecorder?: SpendAuditRecorder;
}

export type SpendScope = "app" | "workspace" | "plan";
export type SpendRefusal = { reason: "cap_reached"; scope: SpendScope; resetAt: string } | { reason: "error"; error: unknown };

/** The caps one call is held to; undefined is no cap. `workspaceScope` says whose cap the workspace's is. */
interface SpendCaps {
  app: number | undefined;
  workspace: number | undefined;
  workspaceScope: "workspace" | "plan";
}

const ROOM = "COALESCE((SELECT spent_micro FROM ai_daily_spend_counters WHERE scope = ? AND day = ?), 0) + ? <= ?";
const RESERVE = `INSERT INTO ai_spend_reservations (id, workspace_id, day, reserved_micro) SELECT ?, ?, ?, ? WHERE ${ROOM} AND ${ROOM}`;
const COUNT =
  "INSERT INTO ai_daily_spend_counters (scope, day, spent_micro) SELECT ?, ?, ? " +
  "WHERE EXISTS (SELECT 1 FROM ai_spend_reservations WHERE id = ? AND workspace_id = ?) " +
  "ON CONFLICT (scope, day) DO UPDATE SET spent_micro = spent_micro + excluded.spent_micro";
const SETTLE =
  "UPDATE ai_daily_spend_counters SET spent_micro = MAX(0, spent_micro + ? - ?) WHERE day = ? AND scope IN (?, ?) " +
  "AND EXISTS (SELECT 1 FROM ai_spend_reservations WHERE id = ? AND workspace_id = ?)";
const CLOSE = "DELETE FROM ai_spend_reservations WHERE id = ? AND workspace_id = ?";
const PRUNE = "DELETE FROM ai_spend_reservations WHERE workspace_id = ? AND day < ?";
const NEAR_ALERT =
  "UPDATE ai_daily_spend_counters SET near_alerted_cap = ? WHERE scope = ? AND day = ? AND COALESCE(near_alerted_cap, -1) < ? AND spent_micro >= ? " +
  "RETURNING scope, spent_micro";
// An upsert: the first refusal of a day can come before anything was counted (a cap below one call's maximum).
const REACHED_ALERT =
  "INSERT INTO ai_daily_spend_counters (scope, day, spent_micro, reached_alerted_cap) VALUES (?, ?, 0, ?) " +
  "ON CONFLICT (scope, day) DO UPDATE SET reached_alerted_cap = excluded.reached_alerted_cap WHERE COALESCE(reached_alerted_cap, -1) < excluded.reached_alerted_cap " +
  "RETURNING scope, spent_micro";

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The app's money caps and prices, checked once. `forCall` opens the money side of one generation. */
export class SpendLimits {
  readonly prices: ReadonlyMap<string, ModelPrice>;
  readonly auditRecorder: SpendAuditRecorder | undefined;
  private readonly app: number | undefined;
  private readonly workspace: number | undefined;
  private readonly plans: ReadonlyMap<string, number>;
  private readonly planLookup: PlanLookup | undefined;
  private readonly defaultPlan: string | undefined;

  constructor(options: SpendOptions = {}) {
    this.prices = parseModelPrices(options.modelPrices);
    this.app = checkSpendCap(options.dailySpendCapMicro, "dailySpendCapMicro");
    this.workspace = checkSpendCap(options.workspaceDailySpendCapMicro, "workspaceDailySpendCapMicro");
    this.plans = parsePlanSpendCaps(options.planDailySpendCaps);
    this.planLookup = options.planLookup;
    this.defaultPlan = options.defaultPlan;
    this.auditRecorder = options.auditRecorder;
  }

  /** True when any money cap is set. */
  get capped(): boolean {
    return this.app !== undefined || this.workspace !== undefined || this.plans.size > 0;
  }

  /** True when a cap is set and the model has no price, so its cost cannot be held to the cap. */
  refusesModel(model: string): boolean {
    return this.capped && !this.prices.has(model);
  }

  /**
   * The caps of a call from this workspace. The workspace's own cap and its plan's both apply, so the lower one decides.
   * A plan that is not listed, or a lookup that is missing or fails, gets the lowest listed cap.
   */
  async capsFor(db: D1Like, workspaceId: string): Promise<SpendCaps> {
    const caps: SpendCaps = { app: this.app, workspace: this.workspace, workspaceScope: "workspace" };
    if (this.plans.size === 0) return caps;
    let plan: string | null | undefined;
    try {
      plan = (await this.planLookup?.currentPlanId(db, workspaceId)) ?? this.defaultPlan;
    } catch (error: unknown) {
      console.error("llm-gateway: reading the workspace's plan failed; it is held to the lowest plan spend cap", errorText(error));
    }
    const planCap = (typeof plan === "string" ? this.plans.get(plan.trim().toLowerCase()) : undefined) ?? Math.min(...this.plans.values());
    if (caps.workspace === undefined || planCap < caps.workspace) return { ...caps, workspace: planCap, workspaceScope: "plan" };
    return caps;
  }

  forCall(db: D1Like, call: { workspaceId: string; logId: string; model: string; maxPromptTokens: number; maxTokens: number }): CallSpend {
    return new CallSpend(this, db, call.workspaceId, call.logId, this.prices.get(call.model), call.maxPromptTokens, call.maxTokens);
  }
}

/** The money side of one generation: at most one open reservation at a time, one per provider attempt. */
export class CallSpend {
  private readonly limits: SpendLimits;
  private readonly db: D1Like;
  private readonly workspaceId: string;
  private readonly logId: string;
  private readonly price: ModelPrice | undefined;
  private readonly maxMicro: number;
  private caps: SpendCaps | undefined;
  private attempts = 0;
  private total = 0;
  private open: { id: string; day: string } | undefined;

  constructor(
    limits: SpendLimits,
    db: D1Like,
    workspaceId: string,
    logId: string,
    price: ModelPrice | undefined,
    maxPromptTokens: number,
    maxCompletionTokens: number,
  ) {
    this.limits = limits;
    this.db = db;
    this.workspaceId = workspaceId;
    this.logId = logId;
    this.price = price;
    this.maxMicro = price ? costInMicro(price, maxPromptTokens, maxCompletionTokens) : 0;
  }

  /** The log column for what the call has cost so far; empty when the model has no price. */
  get logCost(): { cost_micro?: number } {
    return this.price ? { cost_micro: this.total } : {};
  }

  /**
   * Reserves the most one attempt can cost; null when it may run. An earlier attempt still open keeps its whole
   * reservation. With no cap set, only the call's own total is kept and the database is not touched.
   */
  async reserve(now: Date = new Date()): Promise<SpendRefusal | null> {
    await this.keep();
    if (this.limits.capped) {
      if (!this.price) return { reason: "error", error: new Error("the model has no price") };
      this.caps ??= await this.limits.capsFor(this.db, this.workspaceId);
      const { app, workspace, workspaceScope: whose } = this.caps;
      const day = utcDay(now);
      const resetAt = spendResetAt(day);
      if (app === 0) return { reason: "cap_reached", scope: "app", resetAt };
      if (workspace === 0) return { reason: "cap_reached", scope: whose, resetAt };
      const id = `${this.logId}:${this.attempts + 1}`;
      try {
        const full = await this.take(id, day, app ?? Number.MAX_SAFE_INTEGER, workspace ?? Number.MAX_SAFE_INTEGER);
        if (full) {
          await this.alert(full, day, "reached");
          return { reason: "cap_reached", scope: full === "app" ? "app" : whose, resetAt };
        }
      } catch (error: unknown) {
        // The batch may have committed all the same: give back whatever it took.
        await this.finish({ id, day }, 0);
        return { reason: "error", error };
      }
      this.open = { id, day };
      // Checked now, not when the call settles: a call that is cut off must not hide that the cap is near.
      await this.alert("both", day, "near");
    }
    this.attempts += 1;
    this.total += this.maxMicro;
    return null;
  }

  /** The attempt's reservation stays counted in full (it failed, or nothing says what it cost). */
  async keep(): Promise<void> {
    await this.close(this.maxMicro);
  }

  /** Gives the reservation back: no provider was called. */
  async release(): Promise<void> {
    await this.close(0);
  }

  /**
   * Settles the attempt at its reported usage, also when that is more than was reserved: the money is spent. An answer
   * always uses tokens both ways, so a missing, zero or negative count is not believed and the reservation is kept.
   */
  async settle(promptTokens: number | undefined, completionTokens: number | undefined): Promise<void> {
    const reported = (n: number | undefined): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
    if (!this.price || !reported(promptTokens) || !reported(completionTokens)) return this.keep();
    const actual = costInMicro(this.price, promptTokens, completionTokens);
    this.total += actual - this.maxMicro;
    await this.close(actual);
  }

  private async close(actualMicro: number): Promise<void> {
    const open = this.open;
    if (!open) return;
    this.open = undefined;
    await this.finish(open, actualMicro);
  }

  /** The reserve batch. Answers which cap had no room, or null when the amount is reserved. */
  private async take(id: string, day: string, app: number, workspace: number): Promise<"app" | "workspace" | null> {
    const ws = workspaceScope(this.workspaceId);
    const amount = this.maxMicro;
    const yesterday = utcDay(new Date(Date.parse(`${day}T00:00:00.000Z`) - 86_400_000));
    const count = (scope: string) => this.db.prepare(COUNT).bind(scope, day, amount, id, this.workspaceId);
    const results = await this.db.batch([
      this.db.prepare(PRUNE).bind(this.workspaceId, yesterday),
      this.db.prepare(RESERVE).bind(id, this.workspaceId, day, amount, ws, day, amount, workspace, GLOBAL_SCOPE, day, amount, app),
      count(ws),
      count(GLOBAL_SCOPE),
      this.db.prepare("SELECT spent_micro FROM ai_daily_spend_counters WHERE scope = ? AND day = ?").bind(ws, day),
    ]);
    if (Number(results[1]?.meta?.changes ?? 0) === 1) return null;
    const spent = Number((results[4]?.results?.[0] as { spent_micro?: number } | undefined)?.spent_micro ?? 0);
    return spent + amount > workspace ? "workspace" : "app";
  }

  /**
   * The settle batch, tried twice; it changes nothing once the reservation row is gone, so a second try is safe. Never
   * throws: a reservation that cannot be settled stays counted in full, which only makes the cap stricter.
   */
  private async finish(open: { id: string; day: string }, actualMicro: number): Promise<void> {
    let failure: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await this.db.batch([
          this.db.prepare(SETTLE).bind(actualMicro, this.maxMicro, open.day, GLOBAL_SCOPE, workspaceScope(this.workspaceId), open.id, this.workspaceId),
          this.db.prepare(CLOSE).bind(open.id, this.workspaceId),
        ]);
        return;
      } catch (error: unknown) {
        failure = error;
      }
    }
    console.error(`llm-gateway: settling the spend reservation ${open.id} failed; its whole amount stays counted for ${open.day}`, errorText(failure));
  }

  /** Fires each scope's alert at most once per day and cap: the conditional write picks the one call that reports it. */
  private async alert(which: "app" | "workspace" | "both", day: string, kind: "near" | "reached"): Promise<void> {
    const caps = this.caps;
    if (!caps) return;
    const targets: Array<{ scope: SpendScope; counter: string; cap: number }> = [];
    if (caps.app !== undefined && which !== "workspace") targets.push({ scope: "app", counter: GLOBAL_SCOPE, cap: caps.app });
    if (caps.workspace !== undefined && which !== "app")
      targets.push({ scope: caps.workspaceScope, counter: workspaceScope(this.workspaceId), cap: caps.workspace });
    try {
      const statements: D1Statement[] = targets.map((t) =>
        kind === "near"
          ? this.db.prepare(NEAR_ALERT).bind(t.cap, t.counter, day, t.cap, Math.ceil((t.cap * SPEND_ALERT_PERCENT) / 100))
          : this.db.prepare(REACHED_ALERT).bind(t.counter, day, t.cap),
      );
      const results = await this.db.batch(statements);
      for (const [i, target] of targets.entries()) {
        const row = results[i]?.results?.[0] as { spent_micro: number } | undefined;
        if (row) await this.report(kind, target.scope, day, row.spent_micro, target.cap);
      }
    } catch (error: unknown) {
      console.error("llm-gateway: checking the daily spend alert failed", errorText(error));
    }
  }

  private async report(kind: "near" | "reached", scope: SpendScope, day: string, spentMicro: number, capMicro: number): Promise<void> {
    const event = kind === "near" ? "spend_cap_near" : "spend_cap_reached";
    const details = { scope, day, spentMicro, capMicro, resetAt: spendResetAt(day) };
    console.warn(JSON.stringify({ brick: "llm-gateway", event, ...(scope === "app" ? {} : { workspaceId: this.workspaceId }), ...details }));
    if (scope === "app" || !this.limits.auditRecorder) return;
    // The workspace's members read this row and its export carries it, so it has no amounts: those are the owner's, and only
    // in the log line. The update that claimed this alert already lets one call report it, so there is no dedupe key.
    await this.limits.auditRecorder.record(this.db, this.workspaceId, {
      actorId: "system",
      actorType: "system",
      action: `llm-gateway.${event}`,
      targetType: "ai_spend_cap",
      targetId: scope,
      metadata: { scope, day, resetAt: details.resetAt },
    });
  }
}
