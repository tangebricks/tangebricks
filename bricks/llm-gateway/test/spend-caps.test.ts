// Story 14.6 (issue #178): daily caps in money, through the real routes and a real (local) D1, with a fake AI binding.
// Prices are 1 micro-unit per token and every call can cost at most 100: 18 prompt tokens (2 bytes and 16 for framing)
// and 82 completion tokens. No test reaches the network.
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import m0001 from "../migrations/0001_llm_gateway.sql?raw";
import m0002 from "../migrations/0002_billing_status.sql?raw";
import m0003 from "../migrations/0003_daily_call_caps.sql?raw";
import m0004 from "../migrations/0004_daily_spend_caps.sql?raw";
import {
  CallSpend,
  DEFAULT_MODEL_ID,
  MAX_SPEND_CAP_MICRO,
  SpendLimits,
  WorkersAiAdapter,
  costInMicro,
  createAiRoutes,
  parseModelPrices,
  parsePlanSpendCaps,
  spendResetAt,
  utcDay,
} from "../src/index.ts";
import type { AiBindingLike, AiEnv, AiRouteOptions, LlmProviderAdapter, SpendOptions } from "../src/index.ts";

const db = env.DB as D1Like;
const WS_A = "ws_spend_alpha";
const WS_B = "ws_spend_beta";
const PRICES = `${DEFAULT_MODEL_ID}:1000000:1000000`;
const BODY = { prompt: "hi", maxTokens: 82 };
const MOST = 100;

class FakeAi implements AiBindingLike {
  runs = 0;
  gate: Promise<void> | undefined;
  failWith: string | undefined;
  hang = false;
  answer: Record<string, unknown> = { response: "hello", usage: { prompt_tokens: 18, completion_tokens: 82 } };
  async run(): Promise<unknown> {
    this.runs += 1;
    if (this.gate) await this.gate;
    if (this.hang) await new Promise(() => {});
    if (this.failWith) throw new Error(this.failWith);
    return this.answer;
  }
}

function appWith(options: AiRouteOptions, ws = WS_A): Hono<AiEnv> {
  const app = new Hono<AiEnv>();
  app.use("*", async (c, next) => {
    c.set("workspace", { id: ws, role: "member" });
    c.set("user", { uid: "usr_spend" });
    await next();
  });
  app.route("/api", createAiRoutes({ provider: "workers-ai", billing: "none", modelPrices: PRICES, ...options }));
  return app;
}

async function generate(app: Hono<AiEnv>, ai: AiBindingLike | undefined, options: { body?: unknown; db?: D1Like } = {}) {
  const res = await app.fetch(
    new Request("http://localhost/api/ai/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(options.body ?? BODY),
    }),
    { DB: options.db ?? db, ...(ai ? { AI: ai } : {}) },
  );
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

const spent = async (scope: string, day = utcDay()) =>
  (await db.prepare("SELECT spent_micro FROM ai_daily_spend_counters WHERE scope = ? AND day = ?").bind(scope, day).first<{ spent_micro: number }>())
    ?.spent_micro ?? 0;
const calls = async (scope: string) =>
  (await db.prepare("SELECT calls FROM ai_daily_call_counters WHERE scope = ? AND day = ?").bind(scope, utcDay()).first<{ calls: number }>())?.calls ?? 0;
const openReservations = async () => (await db.prepare("SELECT COUNT(*) AS n FROM ai_spend_reservations").first<{ n: number }>())!.n;
const setSpent = (scope: string, micro: number) =>
  db
    .prepare(
      "INSERT INTO ai_daily_spend_counters (scope, day, spent_micro) VALUES (?, ?, ?) ON CONFLICT (scope, day) DO UPDATE SET spent_micro = excluded.spent_micro",
    )
    .bind(scope, utcDay(), micro)
    .run();
const alerts = (warn: { mock: { calls: unknown[][] } }) =>
  warn.mock.calls.flatMap(([line]) => {
    try {
      return [JSON.parse(String(line)) as Record<string, unknown>];
    } catch {
      return [];
    }
  });

/** The database, with every batch that holds a statement matching `match` failing: before it runs, or after it committed. */
function failingBatch(match: RegExp, when: "before" | "after", times = Number.POSITIVE_INFINITY): D1Like {
  const sqlOf = new WeakMap<object, string>();
  let left = times;
  return {
    prepare(sql: string) {
      const statement = db.prepare(sql);
      return new Proxy(statement, {
        get(target, key) {
          if (key === "bind") {
            return (...values: unknown[]) => {
              const bound = target.bind(...values);
              sqlOf.set(bound, sql);
              return bound;
            };
          }
          const value = Reflect.get(target, key) as unknown;
          return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        },
      });
    },
    async batch(statements) {
      const hit = left > 0 && statements.some((s) => match.test(sqlOf.get(s) ?? ""));
      if (hit) left -= 1;
      if (hit && when === "before") throw new Error("D1 is down");
      const results = await db.batch(statements);
      if (hit) throw new Error("connection lost after commit");
      return results;
    },
    exec: (sql: string) => db.exec(sql),
  };
}

beforeEach(async () => {
  expect.hasAssertions();
  for (const table of [
    "ai_generation_logs",
    "ai_prompt_templates",
    "ai_daily_call_counters",
    "ai_request_keys",
    "ai_daily_spend_counters",
    "ai_spend_reservations",
  ]) {
    await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  }
  for (const migration of [m0001, m0002, m0003, m0004]) await applyMigration(db, migration);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("prices and settings", () => {
  it("a cost is a whole number of micro-units, rounded up, also at the largest price and prompt", () => {
    const granite = parseModelPrices(`${DEFAULT_MODEL_ID}:17000:112000`).get(DEFAULT_MODEL_ID)!;
    expect(costInMicro(granite, 1_000_000, 1_000_000)).toBe(129_000);
    expect(costInMicro(granite, 1, 0)).toBe(1); // 0.017 rounds up
    expect(costInMicro(granite, 0, 0)).toBe(0);
    const dear = { promptMicroPerMillion: 999_999_999, completionMicroPerMillion: 999_999_999 };
    expect(costInMicro(dear, 200_000, 4_096)).toBe(204_096_000); // 204095999.795904
    expect(Number.isSafeInteger(costInMicro(dear, Number.MAX_VALUE, Number.MAX_VALUE))).toBe(true);
  });

  it("a malformed price table or cap stops the routes from being created", () => {
    for (const modelPrices of ["m", "m:1", "m:1.5:2", "m:-1:2", ":1:2", "m:1:2000000000"]) {
      expect(() => createAiRoutes({ modelPrices }), modelPrices).toThrow(/modelPrices/);
    }
    for (const planDailySpendCaps of ["free", "free:-1", "free:1.5", "Free:1", `free:${MAX_SPEND_CAP_MICRO + 1}`]) {
      expect(() => createAiRoutes({ planDailySpendCaps }), planDailySpendCaps).toThrow(/planDailySpendCaps/);
    }
    for (const bad of [-2, 1.5, Number.NaN, MAX_SPEND_CAP_MICRO + 1]) {
      expect(() => createAiRoutes({ dailySpendCapMicro: bad }), String(bad)).toThrow(/dailySpendCapMicro/);
      expect(() => createAiRoutes({ workspaceDailySpendCapMicro: bad }), String(bad)).toThrow(/workspaceDailySpendCapMicro/);
    }
    // An entry given twice takes the stricter value: the higher price, the lower cap.
    expect(parseModelPrices("a:b:1:5,a:b:3:2").get("a:b")).toEqual({ promptMicroPerMillion: 3, completionMicroPerMillion: 5 });
    expect(parsePlanSpendCaps("free:9,free:4").get("free")).toBe(4);
  });
});

describe("a call is refused at the cap", () => {
  it("per workspace: 429 with the scope and reset time, the model not called, the call slot given back; another workspace still works", async () => {
    const ai = new FakeAi();
    const options = { workspaceDailySpendCapMicro: 2 * MOST };
    expect((await generate(appWith(options), ai)).status).toBe(200);
    expect((await generate(appWith(options), ai)).status).toBe(200);
    const over = await generate(appWith(options), ai);
    expect(over.status).toBe(429);
    expect(over.json).toEqual({
      error: expect.stringContaining("This workspace's daily spending limit"),
      code: "SPEND_CAP_REACHED",
      scope: "workspace",
      resetAt: spendResetAt(utcDay()),
    });
    expect(Date.parse(String(over.json.resetAt)) - Date.now()).toBeGreaterThan(0);
    expect(ai.runs).toBe(2);
    expect(await spent(`ws:${WS_A}`)).toBe(200);
    expect(await calls("global")).toBe(2);
    expect((await generate(appWith(options, WS_B), ai)).status).toBe(200);
    expect(await spent("global")).toBe(300);
  });

  it("per app: every workspace is refused, and the refused call leaves nothing on its workspace's counter", async () => {
    const ai = new FakeAi();
    const options = { dailySpendCapMicro: MOST };
    expect((await generate(appWith(options), ai)).status).toBe(200);
    for (const ws of [WS_A, WS_B]) {
      const over = await generate(appWith(options, ws), ai);
      expect(over.status).toBe(429);
      expect(over.json).toMatchObject({ code: "SPEND_CAP_REACHED", scope: "app" });
    }
    expect(ai.runs).toBe(1);
    expect(await spent(`ws:${WS_B}`)).toBe(0);
    expect(await spent("global")).toBe(MOST);
    expect(await openReservations()).toBe(0);
  });

  it("per plan: each workspace is held to its own plan's cap", async () => {
    const ai = new FakeAi();
    const plans: Record<string, string | null> = { [WS_A]: "free", [WS_B]: "pro" };
    const options = { planDailySpendCaps: "free:100,pro:300", planLookup: { currentPlanId: async (_: D1Like, ws: string) => plans[ws] ?? null } };
    const outcomes = async (ws: string) => {
      const statuses: number[] = [];
      for (let i = 0; i < 4; i += 1) statuses.push((await generate(appWith(options, ws), ai)).status);
      return statuses;
    };
    expect(await outcomes(WS_A)).toEqual([200, 429, 429, 429]);
    expect(await outcomes(WS_B)).toEqual([200, 200, 200, 429]);
    expect((await generate(appWith(options), ai)).json).toMatchObject({ code: "SPEND_CAP_REACHED", scope: "plan" });
    // An upgrade counts at once, on what the workspace has already spent today.
    plans[WS_A] = "pro";
    expect(await outcomes(WS_A)).toEqual([200, 200, 429, 429]);
  });

  it("the plan cap and the workspace cap both apply; an unknown plan, a failed or a missing lookup gets the lowest plan cap", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const caps = (options: SpendOptions) => new SpendLimits({ planDailySpendCaps: "free:100,pro:900", ...options }).capsFor(db, WS_A);
    const on = (plan: string | null) => ({ currentPlanId: async () => plan });
    expect(await caps({ planLookup: on("pro") })).toMatchObject({ workspace: 900, workspaceScope: "plan" });
    expect(await caps({ planLookup: on("pro"), workspaceDailySpendCapMicro: 500 })).toMatchObject({ workspace: 500, workspaceScope: "workspace" });
    expect(await caps({ planLookup: on("enterprise") })).toMatchObject({ workspace: 100 });
    expect(await caps({ planLookup: on(null) })).toMatchObject({ workspace: 100 });
    expect(await caps({ planLookup: on(null), defaultPlan: "pro" })).toMatchObject({ workspace: 900 });
    expect(await caps({})).toMatchObject({ workspace: 100 });
    const down = { currentPlanId: async () => Promise.reject(new Error("no such table")) };
    expect(await caps({ planLookup: down, defaultPlan: "pro" })).toMatchObject({ workspace: 100 });
  });

  it("a cap of 0 refuses every call without touching the counters", async () => {
    const ai = new FakeAi();
    for (const options of [{ dailySpendCapMicro: 0 }, { workspaceDailySpendCapMicro: 0 }, { planDailySpendCaps: "free:0" }]) {
      expect((await generate(appWith(options), ai)).status).toBe(429);
    }
    expect(ai.runs).toBe(0);
    expect(await spent("global")).toBe(0);
  });

  it("a call that could cost more than is left is refused before it runs", async () => {
    const ai = new FakeAi();
    await setSpent(`ws:${WS_A}`, 101);
    expect((await generate(appWith({ workspaceDailySpendCapMicro: 200 }), ai)).status).toBe(429);
    expect((await generate(appWith({ workspaceDailySpendCapMicro: 201 }), ai)).status).toBe(200);
  });
});

describe("calls that start at once", () => {
  for (const [name, options, workspaces] of [
    ["workspace", { workspaceDailySpendCapMicro: 5 * MOST + 99 }, [WS_A]],
    ["app", { dailySpendCapMicro: 5 * MOST + 99 }, [WS_A, WS_B]],
    ["plan", { planDailySpendCaps: `free:${5 * MOST + 99}` }, [WS_A]],
  ] as Array<[string, AiRouteOptions, string[]]>) {
    it(`20 parallel calls never pass the ${name} cap, even while none has finished`, async () => {
      const ai = new FakeAi();
      let open!: () => void;
      ai.gate = new Promise<void>((resolve) => (open = resolve));
      const pending = Array.from({ length: 20 }, (_, i) => generate(appWith(options, workspaces[i % workspaces.length]!), ai));
      // The 15 refused calls answer while the 5 that run are still held at the model.
      let refused = 0;
      for (const p of pending) void p.then((r) => (refused += r.status === 429 ? 1 : 0));
      await vi.waitFor(() => expect([refused, ai.runs]).toEqual([15, 5]), { timeout: 15_000 });
      expect(await spent("global")).toBe(500);
      expect(await openReservations()).toBe(5);
      open();
      const statuses = (await Promise.all(pending)).map((r) => r.status);
      expect(statuses.filter((s) => s === 200)).toHaveLength(5);
      expect(ai.runs).toBe(5);
      expect(await spent("global")).toBe(500);
      expect(await openReservations()).toBe(0);
    });
  }
});

describe("settling", () => {
  it("a finished call counts what it used, and the rest of its reservation is free again", async () => {
    const ai = new FakeAi();
    ai.answer = { response: "hello", usage: { prompt_tokens: 3, completion_tokens: 7 } };
    const options = { workspaceDailySpendCapMicro: 119 };
    for (let i = 0; i < 2; i += 1) expect((await generate(appWith(options), ai)).status).toBe(200);
    expect(await spent(`ws:${WS_A}`)).toBe(20);
    expect(await spent("global")).toBe(20);
    // 20 spent and 100 to reserve is over 119.
    expect((await generate(appWith(options), ai)).status).toBe(429);
    const row = await db.prepare("SELECT cost_micro FROM ai_generation_logs WHERE workspace_id = ? LIMIT 1").bind(WS_A).first();
    expect(row).toEqual({ cost_micro: 10 });
  });

  it("more usage than was reserved is counted in full", async () => {
    const ai = new FakeAi();
    ai.answer = { response: "hello", usage: { prompt_tokens: 500, completion_tokens: 82 } };
    expect((await generate(appWith({ workspaceDailySpendCapMicro: 400 }), ai)).status).toBe(200);
    expect(await spent(`ws:${WS_A}`)).toBe(582);
    expect((await generate(appWith({ workspaceDailySpendCapMicro: 400 }), ai)).status).toBe(429);
  });

  it("an answer without usage, or with a usage that cannot be right, keeps the whole reservation", async () => {
    const ai = new FakeAi();
    let expected = 0;
    for (const usage of [undefined, { prompt_tokens: 0, completion_tokens: 0 }, { prompt_tokens: 18, completion_tokens: -5 }, { prompt_tokens: 18 }]) {
      ai.answer = { response: "cut o", ...(usage ? { usage } : {}) };
      expect((await generate(appWith({ dailySpendCapMicro: 10_000 }), ai)).status).toBe(200);
      expected += MOST;
      expect(await spent("global"), JSON.stringify(usage)).toBe(expected);
    }
  });

  it("a failed provider call keeps its reservation, so failures cannot run past the cap", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const ai = new FakeAi();
    ai.failWith = "upstream reset";
    const options = { workspaceDailySpendCapMicro: 2 * MOST };
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) statuses.push((await generate(appWith(options), ai)).status);
    expect(statuses).toEqual([502, 502, 429, 429]);
    expect(ai.runs).toBe(2);
    expect(await spent(`ws:${WS_A}`)).toBe(200);
    expect(await openReservations()).toBe(0);
  });

  it("a timed-out call keeps its reservation", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const ai = new FakeAi();
    ai.hang = true;
    const res = await generate(appWith({ dailySpendCapMicro: MOST, adapters: [new WorkersAiAdapter(ai, { timeoutMs: 20 })] }), undefined);
    expect(res.status).toBe(504);
    expect(await spent("global")).toBe(MOST);
    ai.hang = false;
    expect((await generate(appWith({ dailySpendCapMicro: MOST }), ai)).status).toBe(429);
  });

  it("a stream that breaks off after some text keeps its reservation", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const streaming: LlmProviderAdapter = {
      name: "workers-ai",
      async generate() {
        const parts = new ReadableStream<string>({
          pull(controller) {
            controller.enqueue("some ");
            controller.error(new Error("stream cut"));
          },
        });
        let text = "";
        for await (const part of parts) text += part;
        return { text, promptTokens: 1, completionTokens: 1, modelUsed: DEFAULT_MODEL_ID };
      },
    };
    expect((await generate(appWith({ dailySpendCapMicro: 1_000, adapters: [streaming] }), undefined)).status).toBe(502);
    expect(await spent("global")).toBe(MOST);
  });

  it("a call cut off while the model runs stays counted: its reservation was written before the model was called", async () => {
    const ai = new FakeAi();
    ai.gate = new Promise<void>(() => {}); // the Worker is cancelled: this call never finishes
    void generate(appWith({ workspaceDailySpendCapMicro: MOST }), ai);
    await vi.waitFor(() => expect(ai.runs).toBe(1), { timeout: 5_000 });
    expect(await spent(`ws:${WS_A}`)).toBe(MOST);
    expect((await generate(appWith({ workspaceDailySpendCapMicro: MOST }), new FakeAi())).status).toBe(429);
  });

  it("each fallback attempt reserves its own maximum, and none is tried without room for it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const tried: string[] = [];
    const adapter = (name: string, fails: boolean): LlmProviderAdapter => ({
      name,
      async generate() {
        tried.push(name);
        if (fails) throw new Error("down");
        return { text: "ok", promptTokens: 5, completionTokens: 5, modelUsed: DEFAULT_MODEL_ID };
      },
    });
    const options = { fallbackProviders: "second", adapters: [adapter("workers-ai", true), adapter("second", false)] };
    expect((await generate(appWith({ ...options, dailySpendCapMicro: 199 }), undefined)).status).toBe(502);
    expect(tried).toEqual(["workers-ai"]);
    expect(await spent("global")).toBe(100);
    expect(await calls("global")).toBe(1); // the fallback's call slot was given back
    expect((await generate(appWith({ ...options, dailySpendCapMicro: 300 }), undefined)).status).toBe(200);
    expect(await spent("global")).toBe(100 + 100 + 10);
    const row = await db.prepare("SELECT cost_micro FROM ai_generation_logs WHERE workspace_id = ?").bind(WS_A).first();
    expect(row).toEqual({ cost_micro: 110 });
  });

  it("a call the wallet refuses never reached the model: its reservation is given back", async () => {
    const charger = {
      balanceMilli: async () => 1_000_000,
      debit: async () => ({ ok: false as const, code: "INSUFFICIENT_CREDITS" }),
      refund: async () => ({ ok: false as const, code: "NOTHING_TO_REFUND" }),
      settled: async () => null,
    };
    const ai = new FakeAi();
    expect((await generate(appWith({ dailySpendCapMicro: MOST, billing: "wallet", charger }), ai)).status).toBe(402);
    expect(ai.runs).toBe(0);
    expect(await spent("global")).toBe(0);
    expect(await openReservations()).toBe(0);
  });

  it("a call that runs past midnight settles on the day it was reserved", async () => {
    const limits = new SpendLimits({ modelPrices: PRICES, dailySpendCapMicro: 1_000 });
    const call = limits.forCall(db, { workspaceId: WS_A, logId: "ail_midnight", model: DEFAULT_MODEL_ID, maxPromptTokens: 18, maxTokens: 82 });
    expect(call).toBeInstanceOf(CallSpend);
    expect(await call.reserve(new Date("2026-03-01T23:59:59.900Z"))).toBeNull();
    await call.settle(4, 6);
    expect(await spent("global", "2026-03-01")).toBe(10);
    expect(await spent("global")).toBe(0);
  });

  it("a new day starts from zero", async () => {
    const at = (iso: string, logId: string) =>
      new SpendLimits({ modelPrices: PRICES, dailySpendCapMicro: MOST })
        .forCall(db, { workspaceId: WS_A, logId, model: DEFAULT_MODEL_ID, maxPromptTokens: 18, maxTokens: 82 })
        .reserve(new Date(iso));
    expect(await at("2026-03-01T10:00:00Z", "ail_1")).toBeNull();
    expect(await at("2026-03-01T23:00:00Z", "ail_2")).toEqual({ reason: "cap_reached", scope: "app", resetAt: "2026-03-02T00:00:00.000Z" });
    expect(await at("2026-03-02T00:00:00Z", "ail_3")).toBeNull();
    // The first call never settled; two days later its row is cleared away, its day's total is not.
    expect(await at("2026-03-03T00:00:00Z", "ail_4")).toBeNull();
    expect((await db.prepare("SELECT id FROM ai_spend_reservations WHERE workspace_id = ? ORDER BY id").bind(WS_A).all()).results).toEqual([
      { id: "ail_3:1" },
      { id: "ail_4:1" },
    ]);
    expect(await spent("global", "2026-03-01")).toBe(MOST);
  });
});

describe("storage errors", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("a reservation that cannot be written refuses the call", async () => {
    const ai = new FakeAi();
    const res = await generate(appWith({ dailySpendCapMicro: 1_000 }), ai, { db: failingBatch(/INSERT INTO ai_spend_reservations/, "before") });
    expect(res.status).toBe(503);
    expect(res.json.code).toBe("SPEND_CAP_UNAVAILABLE");
    expect(ai.runs).toBe(0);
    expect(await calls("global")).toBe(0);
  });

  it("a reservation that committed but answered with an error is given back", async () => {
    const ai = new FakeAi();
    const res = await generate(appWith({ dailySpendCapMicro: 1_000 }), ai, { db: failingBatch(/INSERT INTO ai_spend_reservations/, "after") });
    expect(res.status).toBe(503);
    expect(await spent("global")).toBe(0);
    expect(await openReservations()).toBe(0);
  });

  it("a settlement that committed but answered with an error is not applied twice", async () => {
    const ai = new FakeAi();
    ai.answer = { response: "hello", usage: { prompt_tokens: 3, completion_tokens: 7 } };
    await setSpent("global", 500);
    const res = await generate(appWith({ dailySpendCapMicro: 1_000 }), ai, { db: failingBatch(/DELETE FROM ai_spend_reservations WHERE id/, "after", 1) });
    expect(res.status).toBe(200);
    expect(await spent("global")).toBe(510);
  });

  it("a settlement that fails leaves the whole reservation counted, and the text is still returned", async () => {
    const ai = new FakeAi();
    ai.answer = { response: "hello", usage: { prompt_tokens: 3, completion_tokens: 7 } };
    const res = await generate(appWith({ dailySpendCapMicro: 1_000 }), ai, { db: failingBatch(/DELETE FROM ai_spend_reservations WHERE id/, "before") });
    expect(res.status).toBe(200);
    expect(await spent("global")).toBe(MOST);
  });
});

describe("unknown prices", () => {
  it("with any money cap set, a model without a price is refused before anything is counted", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const ai = new FakeAi();
    for (const cap of [{ dailySpendCapMicro: 1_000 }, { workspaceDailySpendCapMicro: 1_000 }, { planDailySpendCaps: "free:1000" }]) {
      for (const modelPrices of ["", "some-other-model:1:1"]) {
        const res = await generate(appWith({ ...cap, modelPrices }), ai);
        expect(res.status).toBe(503);
        expect(res.json.code).toBe("MODEL_PRICE_UNKNOWN");
      }
    }
    expect(ai.runs).toBe(0);
    expect(await calls("global")).toBe(0);
  });

  it("a price of 0 is a price: the model runs and costs nothing", async () => {
    const ai = new FakeAi();
    expect((await generate(appWith({ dailySpendCapMicro: 1, modelPrices: `${DEFAULT_MODEL_ID}:0:0` }), ai)).status).toBe(200);
    expect(await spent("global")).toBe(0);
  });

  it("with no money cap, calls run as before: no spend is counted, and no price is needed", async () => {
    const ai = new FakeAi();
    expect((await generate(appWith({ modelPrices: "" }), ai)).status).toBe(200);
    expect((await generate(appWith({ dailySpendCapMicro: -1, workspaceDailySpendCapMicro: -1, planDailySpendCaps: "" }), ai)).status).toBe(200);
    expect((await db.prepare("SELECT COUNT(*) AS n FROM ai_daily_spend_counters").first<{ n: number }>())!.n).toBe(0);
    // A price alone only puts the estimate on the log row.
    const rows = (await db.prepare("SELECT cost_micro FROM ai_generation_logs WHERE workspace_id = ? ORDER BY rowid").bind(WS_A).all()).results;
    expect(rows).toEqual([{ cost_micro: null }, { cost_micro: 100 }]);
  });

  it("the call caps still hold beside a money cap, and a call they refuse reserves nothing", async () => {
    const ai = new FakeAi();
    const options = { workspaceDailyCallCap: 1, workspaceDailySpendCapMicro: 10_000 };
    expect((await generate(appWith(options), ai)).status).toBe(200);
    const over = await generate(appWith(options), ai);
    expect(over.json.code).toBe("DAILY_CAP_REACHED");
    expect(await spent("global")).toBe(MOST);
  });
});

describe("alerts", () => {
  it("near the cap: once per day and counter, in the log and the workspace's audit log", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const record = vi.fn(async () => ({}));
    const ai = new FakeAi();
    const options = { workspaceDailySpendCapMicro: 1_000, dailySpendCapMicro: 100_000, auditRecorder: { record } };
    await setSpent(`ws:${WS_A}`, 699);
    expect((await generate(appWith(options), ai)).status).toBe(200); // 799
    expect(alerts(warn)).toEqual([]);
    expect((await generate(appWith(options), ai)).status).toBe(200); // 899
    expect((await generate(appWith(options), ai)).status).toBe(200); // 999
    expect(alerts(warn)).toEqual([
      {
        brick: "llm-gateway",
        event: "spend_cap_near",
        workspaceId: WS_A,
        scope: "workspace",
        day: utcDay(),
        spentMicro: 899,
        capMicro: 1_000,
        resetAt: spendResetAt(utcDay()),
      },
    ]);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]).toMatchObject([expect.anything(), WS_A, { action: "llm-gateway.spend_cap_near", targetId: "workspace" }]);
    // The workspace reads this row: the owner's amounts are only in the log line above.
    expect((record.mock.calls[0] as unknown as [unknown, unknown, { metadata: unknown }])[2].metadata).toEqual({
      scope: "workspace",
      day: utcDay(),
      resetAt: spendResetAt(utcDay()),
    });
  });

  it("parallel calls passing the threshold together report it once; the first refusal is reported once too", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ai = new FakeAi();
    await Promise.all(Array.from({ length: 20 }, () => generate(appWith({ dailySpendCapMicro: 1_000 }), ai)));
    const events = alerts(warn).map((a) => `${String(a.event)}:${String(a.scope)}`);
    expect(events.sort()).toEqual(["spend_cap_near:app", "spend_cap_reached:app"]);
  });

  it("near the cap is reported although no call ever settles", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ai = new FakeAi();
    ai.gate = new Promise<void>(() => {}); // every call is cut off
    for (let i = 0; i < 4; i += 1) void generate(appWith({ dailySpendCapMicro: 500 }), ai);
    await vi.waitFor(() => expect(ai.runs).toBe(4), { timeout: 5_000 });
    expect(alerts(warn)).toMatchObject([{ event: "spend_cap_near", scope: "app", spentMicro: 400 }]);
  });

  it("near the cap is reported before the refusal when one call's maximum is a large part of the cap", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ai = new FakeAi();
    ai.answer = { response: "hello", usage: { prompt_tokens: 3, completion_tokens: 7 } };
    let status = 200;
    while (status === 200) status = (await generate(appWith({ dailySpendCapMicro: 200 }), ai)).status;
    expect(ai.runs).toBe(11);
    expect(alerts(warn).map((a) => a.event)).toEqual(["spend_cap_near", "spend_cap_reached"]);
  });

  it("a cap below one call's maximum is reported once at the first refusal, although nothing was counted yet", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (let i = 0; i < 3; i += 1) expect((await generate(appWith({ dailySpendCapMicro: 50 }), new FakeAi())).status).toBe(429);
    expect(alerts(warn)).toMatchObject([{ event: "spend_cap_reached", scope: "app", spentMicro: 0, capMicro: 50 }]);
  });

  it("a plan upgrade during the day is alerted for its own, higher cap", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let plan = "free";
    const options = { planDailySpendCaps: "free:100,pro:300", planLookup: { currentPlanId: async () => plan } };
    for (const next of ["free", "free", "pro", "pro", "pro", "free"]) {
      plan = next;
      await generate(appWith(options), new FakeAi());
    }
    expect(alerts(warn).map((a) => `${String(a.event)}:${String(a.capMicro)}`)).toEqual([
      "spend_cap_near:100",
      "spend_cap_reached:100",
      "spend_cap_near:300",
      "spend_cap_reached:300",
    ]);
  });

  it("an alert that cannot be recorded does not fail the call", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const auditRecorder = { record: async () => Promise.reject(new Error("audit down")) };
    expect((await generate(appWith({ workspaceDailySpendCapMicro: 110, auditRecorder }), new FakeAi())).status).toBe(200);
    expect(error).toHaveBeenCalled();
  });
});
