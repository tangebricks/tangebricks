// Story 3.5: the Workers AI provider, charged to the wallet, with hard cost caps. Every row of the story's I/O matrix,
// through the real routes and a real (local) D1, with a fake AI binding: no test reaches the network.
//
//   - a call with credit, under the caps, on an allowed model: 200, one debit at the usage cost, counter +1;
//   - no credit: 402, the model is not called, nothing charged, the slot given back;
//   - a global or workspace cap reached, or a cap of 0: 429 DAILY_CAP_REACHED, the model is not called, nothing charged;
//   - N parallel calls with a cap of N-2: exactly N-2 reach the model;
//   - a model not on the allowlist: 400; maxTokens 10000: clamped to the ceiling;
//   - Workers AI throws or times out: 502 or 504, nothing charged, the reservation released;
//   - the same Idempotency-Key twice: one model call and one charge;
//   - no AI binding: 503 NOT_CONFIGURED; a counter storage error: refused (fail closed);
//   - no usage reported: the reserved worst case is charged; prompts and outputs are never logged.
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import migration from "../migrations/0001_llm_gateway.sql?raw";
import migration0002 from "../migrations/0002_billing_status.sql?raw";
import migration0003 from "../migrations/0003_daily_call_caps.sql?raw";
import {
  DEFAULT_DAILY_CALL_CAP,
  DEFAULT_MAX_TOKENS_CAP,
  DEFAULT_MODEL_ID,
  DEFAULT_MODELS,
  DEFAULT_WORKSPACE_DAILY_CALL_CAP,
  LlmGatewayService,
  UNPAID_CAP_AUTO,
  checkUnpaidCap,
  defaultUnpaidCallCap,
  ProviderEmptyAnswerError,
  ProviderTimeoutError,
  WorkersAiAdapter,
  createAiRoutes,
  parseModelRates,
  readWorkersAiOutput,
  takeCallSlot,
  utcDay,
} from "../src/index.ts";
import type { AiBindingLike, AiEnv, AiRouteOptions, ChargeOutcome, CreditCharger, LlmProviderAdapter } from "../src/index.ts";

const db = env.DB as D1Like;
const WS_A = "ws_cap_alpha";
const WS_B = "ws_cap_beta";
const USER = "usr_cap";
const PROMPT = "Say hi in five words";

/** A stand-in for the Worker's AI binding: records every run, answers with usage, can throw, hang or be held. */
class FakeAi implements AiBindingLike {
  runs: Array<{ model: string; input: Record<string, unknown> }> = [];
  gate: Promise<void> | undefined;
  failWith: string | undefined;
  hang = false;
  answer: Record<string, unknown> = { response: "Hi there, nice to meet!", usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } };
  async run(model: string, input: Record<string, unknown>): Promise<unknown> {
    this.runs.push({ model, input });
    if (this.gate) await this.gate;
    if (this.hang) await new Promise(() => {});
    if (this.failWith) throw new Error(this.failWith);
    return this.answer;
  }
}

/** An in-memory wallet with the charger's shape (debit is the balance check; refunds at most what was debited). */
class FakeCharger implements CreditCharger {
  balances = new Map<string, number>();
  /** Story 6.9: workspaces that have never paid; every other workspace has (so the 3.5 tests keep their meaning). */
  unpaid = new Set<string>();
  hasPaidCalls = 0;
  async hasPaid(_db: D1Like, workspaceId: string) {
    this.hasPaidCalls += 1;
    return !this.unpaid.has(workspaceId);
  }
  debits: Array<{ workspaceId: string; credits: number; key: string }> = [];
  refunds: Array<{ workspaceId: string; credits: number; key: string }> = [];
  async balanceMilli(_db: D1Like, workspaceId: string) {
    return (this.balances.get(workspaceId) ?? 0) * 1000;
  }
  async debit(_db: D1Like, workspaceId: string, milli: number, key: string): Promise<ChargeOutcome> {
    const credits = milli / 1000;
    const balance = this.balances.get(workspaceId) ?? 0;
    if (balance < credits) return { ok: false, code: "INSUFFICIENT_CREDITS" };
    if (this.debits.some((d) => d.workspaceId === workspaceId && d.key === key)) return { ok: true };
    this.balances.set(workspaceId, balance - credits);
    this.debits.push({ workspaceId, credits, key });
    return { ok: true };
  }
  async refund(_db: D1Like, workspaceId: string, milli: number, key: string, againstKey: string): Promise<ChargeOutcome> {
    const debit = this.debits.find((d) => d.workspaceId === workspaceId && d.key === againstKey);
    if (!debit) return { ok: false, code: "NOTHING_TO_REFUND" };
    if (this.refunds.some((d) => d.workspaceId === workspaceId && d.key === key)) return { ok: true };
    const amount = Math.min(milli / 1000, debit.credits);
    this.balances.set(workspaceId, (this.balances.get(workspaceId) ?? 0) + amount);
    this.refunds.push({ workspaceId, credits: amount, key });
    return { ok: true };
  }
  async settled(_db: D1Like, workspaceId: string, key: string) {
    const entry = [...this.debits, ...this.refunds].find((d) => d.workspaceId === workspaceId && d.key === key);
    return entry ? { milli: entry.credits * 1000 } : null;
  }
  /** What the workspace paid in all: debits less refunds. */
  paid(workspaceId: string): number {
    const sum = (list: Array<{ workspaceId: string; credits: number }>) => list.filter((e) => e.workspaceId === workspaceId).reduce((t, e) => t + e.credits, 0);
    return sum(this.debits) - sum(this.refunds);
  }
}

function appWith(options: AiRouteOptions, ws = WS_A): Hono<AiEnv> {
  const app = new Hono<AiEnv>();
  app.use("*", async (c, next) => {
    c.set("workspace", { id: ws, role: "member" });
    c.set("user", { uid: USER });
    c.set("ctx", Object.freeze({ userId: USER, workspaceId: ws, role: "member" }));
    await next();
  });
  app.route("/api", createAiRoutes({ provider: "workers-ai", ...options }));
  return app;
}

async function generate(
  app: Hono<AiEnv>,
  body: unknown,
  bindings: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  const res = await app.fetch(
    new Request("http://localhost/api/ai/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
    { DB: db, ...bindings },
  );
  const text = await res.text();
  return { status: res.status, json: JSON.parse(text) as Record<string, unknown>, text };
}

async function counter(scope: string): Promise<number> {
  const row = await db.prepare("SELECT calls FROM ai_daily_call_counters WHERE scope = ? AND day = ?").bind(scope, utcDay()).first<{ calls: number }>();
  return row?.calls ?? 0;
}

async function setCounter(scope: string, calls: number): Promise<void> {
  await db
    .prepare("INSERT INTO ai_daily_call_counters (scope, day, calls) VALUES (?, ?, ?) ON CONFLICT (scope, day) DO UPDATE SET calls = excluded.calls")
    .bind(scope, utcDay(), calls)
    .run();
}

beforeEach(async () => {
  expect.hasAssertions();
  for (const table of ["ai_generation_logs", "ai_prompt_templates", "ai_daily_call_counters", "ai_request_keys"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  }
  await applyMigration(db, migration);
  await applyMigration(db, migration0002);
  await applyMigration(db, migration0003);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const nextUtcDay = () => new Date(new Date().setUTCHours(24, 0, 0, 0)).toISOString();

describe("defaults (story 3.5)", () => {
  it("allow exactly one small Workers AI text model, a 256-token ceiling and caps of 200 per app and 50 per workspace per UTC day", () => {
    expect(parseModelRates(DEFAULT_MODELS)).toEqual([{ id: "@cf/ibm-granite/granite-4.0-h-micro", promptCreditsPer1k: 0.1, completionCreditsPer1k: 0.5 }]);
    expect(DEFAULT_MODEL_ID.startsWith("@cf/")).toBe(true);
    expect(DEFAULT_MAX_TOKENS_CAP).toBe(256);
    expect(DEFAULT_DAILY_CALL_CAP).toBe(200);
    expect(DEFAULT_WORKSPACE_DAILY_CALL_CAP).toBe(50);
  });

  it("a bad cap is refused when the routes are created", () => {
    for (const bad of [-1, 1.5, 5_001, 100_001, Number.NaN]) {
      expect(() => createAiRoutes({ dailyCallCap: bad }), String(bad)).toThrow(/dailyCallCap/);
      expect(() => createAiRoutes({ workspaceDailyCallCap: bad }), String(bad)).toThrow(/workspaceDailyCallCap/);
    }
    // The hard maxima: 5000 calls a day, a 4096-token ceiling.
    expect(() => createAiRoutes({ dailyCallCap: 5_000, workspaceDailyCallCap: 5_000, maxTokens: 4_096 })).not.toThrow();
    for (const bad of [0, 4_097, 131_072]) expect(() => createAiRoutes({ maxTokens: bad }), String(bad)).toThrow(/maxTokens/);
    expect(() => new LlmGatewayService(db, [], undefined, { maxTokensCap: 4_097 })).toThrow(/maxTokens/);
  });

  it("the manifest's settings allow at most 5000 calls a day and a 4096-token ceiling", async () => {
    const manifest = (await import("../brick.manifest.json")).default as { settings: Record<string, { max?: number }> };
    expect(manifest.settings.dailyCallCap!.max).toBe(5_000);
    expect(manifest.settings.workspaceDailyCallCap!.max).toBe(5_000);
    expect(manifest.settings.maxTokens!.max).toBe(4_096);
  });

  it("with the Workers AI adapter, the caps apply with billing none too", async () => {
    const ai = new FakeAi();
    const app = appWith({ billing: "none", workspaceDailyCallCap: 1 });
    expect((await generate(app, { prompt: PROMPT }, { AI: ai })).status).toBe(200);
    const over = await generate(app, { prompt: PROMPT }, { AI: ai });
    expect(over.status).toBe(429);
    expect(ai.runs).toHaveLength(1);
  });
});

describe("Workers AI, charged to the wallet (story 3.5)", () => {
  it("a call with credit, under the caps, on the default model: 200 with text, one debit at the usage cost, counter +1", async () => {
    const ai = new FakeAi();
    const charger = new FakeCharger();
    charger.balances.set(WS_A, 10);
    const res = await generate(appWith({ charger }), { prompt: PROMPT }, { AI: ai });
    expect(res.status, res.text).toBe(200);
    expect(res.json.result).toMatchObject({ text: "Hi there, nice to meet!", provider: "workers-ai", model: DEFAULT_MODEL_ID, billed: true });
    // The binding got the default model, the prompt as a user message and the 256-token ceiling.
    expect(ai.runs).toEqual([{ model: DEFAULT_MODEL_ID, input: { messages: [{ role: "user", content: PROMPT }], max_tokens: 256, temperature: 0.7 } }]);
    // Reserve ceil((20 + 16) * 0.1/1000 + 256 * 0.5/1000) = 1; usage 12 + 8 -> 1 (at least 1 per call): nothing refunded.
    expect(charger.debits).toHaveLength(1);
    expect(charger.paid(WS_A)).toBe(1);
    expect(charger.balances.get(WS_A)).toBe(9);
    expect(await counter("global")).toBe(1);
    expect(await counter(`ws:${WS_A}`)).toBe(1);
    const row = await db
      .prepare("SELECT prompt_tokens, completion_tokens, cost_credits, billing_status FROM ai_generation_logs WHERE workspace_id = ?")
      .bind(WS_A)
      .first();
    expect(row).toEqual({ prompt_tokens: 12, completion_tokens: 8, cost_credits: 1, billing_status: "charged" });
  });

  it("the actual cost is the reported usage: a pricier call keeps its cost and the rest of the reservation is refunded", async () => {
    const ai = new FakeAi();
    ai.answer = { response: "long answer", usage: { prompt_tokens: 30, completion_tokens: 100 } };
    const charger = new FakeCharger();
    charger.balances.set(WS_A, 100);
    // At 10:20 per 1k: reserve ceil(0.36 + 5.12) = 6; usage ceil(0.3 + 2) = 3, so 3 is refunded.
    const res = await generate(appWith({ charger, models: `${DEFAULT_MODEL_ID}:10:20` }), { prompt: PROMPT }, { AI: ai });
    expect(res.status, res.text).toBe(200);
    expect(res.json.result).toMatchObject({ costCredits: 3, promptTokens: 30, completionTokens: 100 });
    expect(charger.debits.map((d) => d.credits)).toEqual([6]);
    expect(charger.refunds.map((d) => d.credits)).toEqual([3]);
    expect(charger.paid(WS_A)).toBe(3);
  });

  it("no usage reported: the reserved worst case is charged", async () => {
    const ai = new FakeAi();
    ai.answer = { response: "no usage here" };
    const charger = new FakeCharger();
    charger.balances.set(WS_A, 100);
    const res = await generate(appWith({ charger, models: `${DEFAULT_MODEL_ID}:10:20` }), { prompt: PROMPT }, { AI: ai });
    expect(res.status, res.text).toBe(200);
    expect(res.json.result).toMatchObject({ costCredits: 6, promptTokens: 36, completionTokens: 256 });
    expect(charger.refunds).toEqual([]);
    expect(charger.paid(WS_A)).toBe(6);
  });

  it("insufficient credit: 402, the model is not called, nothing is charged and the slot is given back", async () => {
    const ai = new FakeAi();
    const charger = new FakeCharger();
    const res = await generate(appWith({ charger, workspaceDailyCallCap: 1 }), { prompt: PROMPT }, { AI: ai });
    expect(res.status, res.text).toBe(402);
    expect(res.json.code).toBe("INSUFFICIENT_CREDITS");
    expect(ai.runs).toHaveLength(0);
    expect(charger.debits).toHaveLength(0);
    expect(await counter("global")).toBe(0);
    expect(await counter(`ws:${WS_A}`)).toBe(0);
    // The slot really is free: with credit, the workspace's one call goes through.
    charger.balances.set(WS_A, 5);
    expect((await generate(appWith({ charger, workspaceDailyCallCap: 1 }), { prompt: PROMPT }, { AI: ai })).status).toBe(200);
  });

  it("a workspace's cap reached: 429 DAILY_CAP_REACHED, the model is not called and nothing is charged; another workspace still works", async () => {
    const ai = new FakeAi();
    const charger = new FakeCharger();
    charger.balances.set(WS_A, 100);
    charger.balances.set(WS_B, 100);
    const options = { charger, workspaceDailyCallCap: 2 };
    expect((await generate(appWith(options), { prompt: PROMPT }, { AI: ai })).status).toBe(200);
    expect((await generate(appWith(options), { prompt: PROMPT }, { AI: ai })).status).toBe(200);
    const over = await generate(appWith(options), { prompt: PROMPT }, { AI: ai });
    expect(over.status, over.text).toBe(429);
    expect(over.json.code).toBe("DAILY_CAP_REACHED");
    expect(over.json).toMatchObject({ scope: "workspace", resetAt: nextUtcDay() });
    expect(ai.runs).toHaveLength(2);
    expect(charger.debits).toHaveLength(2);
    expect(await counter(`ws:${WS_A}`)).toBe(2);
    expect(await counter("global")).toBe(2); // the refused call's global slot was given back
    expect((await generate(appWith(options, WS_B), { prompt: PROMPT }, { AI: ai })).status).toBe(200);
  });

  it("the global cap reached: 429 for every workspace, nothing charged, the model not called", async () => {
    const ai = new FakeAi();
    const charger = new FakeCharger();
    charger.balances.set(WS_A, 100);
    charger.balances.set(WS_B, 100);
    await setCounter("global", 3);
    for (const ws of [WS_A, WS_B]) {
      const res = await generate(appWith({ charger, dailyCallCap: 3 }, ws), { prompt: PROMPT }, { AI: ai });
      expect(res.status, res.text).toBe(429);
      expect(res.json.code).toBe("DAILY_CAP_REACHED");
      expect(res.json).toMatchObject({ scope: "app", resetAt: nextUtcDay() });
    }
    expect(ai.runs).toHaveLength(0);
    expect(charger.debits).toHaveLength(0);
    expect(await counter("global")).toBe(3);
  });

  it("the caps are per UTC day: yesterday's count does not hold today's calls back", async () => {
    const ai = new FakeAi();
    const charger = new FakeCharger();
    charger.balances.set(WS_A, 100);
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    await db.prepare("INSERT INTO ai_daily_call_counters (scope, day, calls) VALUES ('global', ?, 5)").bind(yesterday).run();
    expect((await generate(appWith({ charger, dailyCallCap: 5 }), { prompt: PROMPT }, { AI: ai })).status).toBe(200);
  });

  it("a cap of 0 refuses every call (429) without calling the model or touching the counter", async () => {
    const ai = new FakeAi();
    const charger = new FakeCharger();
    charger.balances.set(WS_A, 100);
    for (const options of [{ dailyCallCap: 0 }, { workspaceDailyCallCap: 0 }]) {
      const res = await generate(appWith({ charger, ...options }), { prompt: PROMPT }, { AI: ai });
      expect(res.status, res.text).toBe(429);
      expect(res.json.code).toBe("DAILY_CAP_REACHED");
    }
    expect(ai.runs).toHaveLength(0);
    expect(charger.debits).toHaveLength(0);
    expect((await db.prepare("SELECT COUNT(*) AS n FROM ai_daily_call_counters").first<{ n: number }>())?.n).toBe(0);
  });

  it("N parallel calls with a cap of N-2: exactly N-2 reach the model, the rest get 429", async () => {
    const N = 8;
    const ai = new FakeAi();
    let release!: () => void;
    ai.gate = new Promise<void>((resolve) => (release = resolve));
    const charger = new FakeCharger();
    charger.balances.set(WS_A, 1000);
    const app = appWith({ charger, workspaceDailyCallCap: N - 2 });
    const settled: number[] = [];
    const calls = Array.from({ length: N }, () =>
      generate(app, { prompt: PROMPT }, { AI: ai }).then((r) => {
        settled.push(r.status);
        return r;
      }),
    );
    for (let i = 0; i < 400 && ai.runs.length + settled.length < N; i += 1) await new Promise((r) => setTimeout(r, 5));
    expect(ai.runs).toHaveLength(N - 2);
    expect(settled).toEqual([429, 429]);
    release();
    const results = await Promise.all(calls);
    expect(results.map((r) => r.status).sort()).toEqual([...Array(N - 2).fill(200), 429, 429]);
    expect(ai.runs).toHaveLength(N - 2);
    expect(await counter(`ws:${WS_A}`)).toBe(N - 2);
    expect(charger.debits).toHaveLength(N - 2);
  });

  it("parallel calls on the global cap from two workspaces never pass it", async () => {
    const ai = new FakeAi();
    const charger = new FakeCharger();
    charger.balances.set(WS_A, 1000);
    charger.balances.set(WS_B, 1000);
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => generate(appWith({ charger, dailyCallCap: 4 }, i % 2 === 0 ? WS_A : WS_B), { prompt: PROMPT }, { AI: ai })),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(4);
    expect(results.filter((r) => r.status === 429)).toHaveLength(6);
    expect(ai.runs).toHaveLength(4);
    expect(await counter("global")).toBe(4);
  });

  it("a model not on the allowlist: 400, the model is not called, nothing counted or charged", async () => {
    const ai = new FakeAi();
    const charger = new FakeCharger();
    charger.balances.set(WS_A, 100);
    const res = await generate(appWith({ charger }), { prompt: PROMPT, model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" }, { AI: ai });
    expect(res.status).toBe(400);
    expect(res.json.code).toBe("MODEL_NOT_ALLOWED");
    expect(ai.runs).toHaveLength(0);
    expect(charger.debits).toHaveLength(0);
    expect(await counter("global")).toBe(0);
  });

  it("maxTokens 10000 is clamped to the ceiling: the binding gets max_tokens 256 and the reservation is priced at 256", async () => {
    const ai = new FakeAi();
    ai.answer = { response: "x" };
    const charger = new FakeCharger();
    charger.balances.set(WS_A, 100);
    const res = await generate(appWith({ charger, models: `${DEFAULT_MODEL_ID}:10:20` }), { prompt: PROMPT, maxTokens: 10_000 }, { AI: ai });
    expect(res.status, res.text).toBe(200);
    expect(ai.runs[0]!.input.max_tokens).toBe(256);
    expect(charger.debits.map((d) => d.credits)).toEqual([6]); // ceil(0.36 + 256 * 20 / 1000), not 10000 tokens
  });

  it("Workers AI throws: 502 PROVIDER_ERROR with no provider text, nothing charged, the reservation released, the slot kept", async () => {
    const ai = new FakeAi();
    ai.failWith = `upstream 5xx for prompt "${PROMPT}" key sk-LEAK`;
    const charger = new FakeCharger();
    charger.balances.set(WS_A, 100);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await generate(appWith({ charger }), { prompt: PROMPT }, { AI: ai });
    expect(res.status).toBe(502);
    expect(res.json).toMatchObject({ code: "PROVIDER_ERROR", error: "The AI provider could not complete the request" });
    expect(res.text).not.toMatch(/sk-LEAK|upstream/);
    expect(charger.paid(WS_A)).toBe(0);
    expect(charger.balances.get(WS_A)).toBe(100);
    expect(await counter(`ws:${WS_A}`)).toBe(1); // the model was reached: the account may have paid
    // The gateway's own log lines never carry the prompt.
    expect(logged.mock.calls.flat().join(" ")).not.toContain("five words");
  });

  it("Workers AI times out: 504 PROVIDER_TIMEOUT; the account may have paid, so the whole reservation is charged and the slot kept", async () => {
    const ai = new FakeAi();
    ai.hang = true;
    const charger = new FakeCharger();
    charger.balances.set(WS_A, 100);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const app = appWith({ charger, models: `${DEFAULT_MODEL_ID}:10:20`, adapters: [new WorkersAiAdapter(ai, { timeoutMs: 20 })] });
    const res = await generate(app, { prompt: PROMPT }, {});
    expect(res.status, res.text).toBe(504);
    expect(res.json).toMatchObject({ code: "PROVIDER_TIMEOUT", chargedCredits: 6 });
    expect(charger.paid(WS_A)).toBe(6);
    expect(charger.refunds).toHaveLength(0);
    expect(await counter(`ws:${WS_A}`)).toBe(1);
    const row = await db.prepare("SELECT cost_credits, billing_status FROM ai_generation_logs WHERE workspace_id = ?").bind(WS_A).first();
    expect(row).toEqual({ cost_credits: 6, billing_status: "charged" });
  });

  it("Workers AI answers with no text: 502, the whole reservation is charged (not refunded), the slot kept", async () => {
    const ai = new FakeAi();
    ai.answer = { response: "", usage: { prompt_tokens: 3, completion_tokens: 0 } };
    const charger = new FakeCharger();
    charger.balances.set(WS_A, 100);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await generate(appWith({ charger, models: `${DEFAULT_MODEL_ID}:10:20` }), { prompt: PROMPT }, { AI: ai });
    expect(res.status, res.text).toBe(502);
    expect(res.json).toMatchObject({ code: "PROVIDER_ERROR", chargedCredits: 6 });
    expect(charger.paid(WS_A)).toBe(6);
    expect(await counter(`ws:${WS_A}`)).toBe(1);
  });

  it("the same Idempotency-Key twice (even in parallel): one model call, one charge; the repeat gets 409", async () => {
    const ai = new FakeAi();
    const charger = new FakeCharger();
    charger.balances.set(WS_A, 100);
    const app = appWith({ charger });
    const [a, b] = await Promise.all([
      generate(app, { prompt: PROMPT }, { AI: ai }, { "Idempotency-Key": "req-1" }),
      generate(app, { prompt: PROMPT }, { AI: ai }, { "Idempotency-Key": "req-1" }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const again = await generate(app, { prompt: PROMPT }, { AI: ai }, { "Idempotency-Key": "req-1" });
    expect(again.status).toBe(409);
    expect(again.json.code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(ai.runs).toHaveLength(1);
    expect(charger.debits).toHaveLength(1);
    expect(await counter(`ws:${WS_A}`)).toBe(1);
    // The same key in another workspace is a different request.
    charger.balances.set(WS_B, 100);
    expect((await generate(appWith({ charger }, WS_B), { prompt: PROMPT }, { AI: ai }, { "Idempotency-Key": "req-1" })).status).toBe(200);
    // A malformed key is refused before anything happens.
    const bad = await generate(app, { prompt: PROMPT }, { AI: ai }, { "Idempotency-Key": "bad key!" });
    expect(bad.status).toBe(400);
    expect(bad.json.code).toBe("INVALID_IDEMPOTENCY_KEY");
    expect(ai.runs).toHaveLength(2);
  });

  it("a replay gets 409 with the first call's log id; the key row stores the user and is marked done", async () => {
    const ai = new FakeAi();
    const charger = new FakeCharger();
    charger.balances.set(WS_A, 100);
    const app = appWith({ charger });
    expect((await generate(app, { prompt: PROMPT }, { AI: ai }, { "Idempotency-Key": "k-log" })).status).toBe(200);
    const again = await generate(app, { prompt: PROMPT }, { AI: ai }, { "Idempotency-Key": "k-log" });
    expect(again.status).toBe(409);
    const logRow = await db.prepare("SELECT id FROM ai_generation_logs WHERE workspace_id = ?").bind(WS_A).first<{ id: string }>();
    expect(again.json.logId).toBe(logRow!.id);
    const keyRow = await db.prepare("SELECT user_id, status, log_id FROM ai_request_keys WHERE workspace_id = ? AND request_key = 'k-log'").bind(WS_A).first();
    expect(keyRow).toEqual({ user_id: USER, status: "done", log_id: logRow!.id });
  });

  it("a used key expires after 24 hours and a pending claim left by a crash after 10 minutes", async () => {
    const ai = new FakeAi();
    const charger = new FakeCharger();
    charger.balances.set(WS_A, 100);
    const app = appWith({ charger });
    const insert = (key: string, status: string, age: string) =>
      db
        .prepare(
          `INSERT INTO ai_request_keys (workspace_id, request_key, log_id, user_id, status, created_at) VALUES (?, ?, 'ail_old', ?, ?, datetime('now', ?))`,
        )
        .bind(WS_A, key, USER, status, age)
        .run();
    await insert("done-old", "done", "-25 hours");
    await insert("done-new", "done", "-23 hours");
    await insert("pending-old", "pending", "-11 minutes");
    await insert("pending-new", "pending", "-5 minutes");
    expect((await generate(app, { prompt: PROMPT }, { AI: ai }, { "Idempotency-Key": "done-old" })).status).toBe(200);
    expect((await generate(app, { prompt: PROMPT }, { AI: ai }, { "Idempotency-Key": "done-new" })).status).toBe(409);
    expect((await generate(app, { prompt: PROMPT }, { AI: ai }, { "Idempotency-Key": "pending-old" })).status).toBe(200);
    const pending = await generate(app, { prompt: PROMPT }, { AI: ai }, { "Idempotency-Key": "pending-new" });
    expect(pending.status).toBe(409);
    expect(pending.json.logId).toBe("ail_old");
    expect(ai.runs).toHaveLength(2);
  });

  it("a call refused for credit releases its Idempotency-Key, so the same key works once the wallet is funded", async () => {
    const ai = new FakeAi();
    const charger = new FakeCharger();
    const app = appWith({ charger });
    expect((await generate(app, { prompt: PROMPT }, { AI: ai }, { "Idempotency-Key": "retry-me" })).status).toBe(402);
    charger.balances.set(WS_A, 10);
    expect((await generate(app, { prompt: PROMPT }, { AI: ai }, { "Idempotency-Key": "retry-me" })).status).toBe(200);
    expect(ai.runs).toHaveLength(1);
  });

  it("no AI binding: 503 NOT_CONFIGURED, unchanged; a binding without run() is not a binding", async () => {
    const charger = new FakeCharger();
    charger.balances.set(WS_A, 100);
    for (const bindings of [{}, { AI: { notRun: true } }]) {
      const res = await generate(appWith({ charger }), { prompt: PROMPT }, bindings);
      expect(res.status, res.text).toBe(503);
      expect(res.json.code).toBe("NOT_CONFIGURED");
    }
    expect(charger.debits).toHaveLength(0);
    expect(await counter("global")).toBe(0);
  });

  it("a counter storage error refuses the call (fail closed): 503 DAILY_CAP_UNAVAILABLE, nothing charged, the model not called", async () => {
    const ai = new FakeAi();
    const charger = new FakeCharger();
    charger.balances.set(WS_A, 100);
    vi.spyOn(console, "error").mockImplementation(() => {});
    await db.prepare("DROP TABLE ai_daily_call_counters").run();
    const res = await generate(appWith({ charger }), { prompt: PROMPT }, { AI: ai });
    expect(res.status, res.text).toBe(503);
    expect(res.json.code).toBe("DAILY_CAP_UNAVAILABLE");
    expect(ai.runs).toHaveLength(0);
    expect(charger.debits).toHaveLength(0);
  });

  it("the workspace slot is taken first; a storage error on the app counter gives it back and refuses the call", async () => {
    const real = db as unknown as D1Like;
    let workspaceTaken = false;
    const flaky: D1Like = {
      batch: (s) => real.batch(s),
      exec: (q) => real.exec(q),
      prepare(q) {
        const stmt = real.prepare(q);
        if (!q.startsWith("INSERT INTO ai_daily_call_counters")) return stmt;
        return {
          ...stmt,
          bind(...values: unknown[]) {
            const bound = stmt.bind(...values);
            if (values[0] === `ws:${WS_A}`) {
              workspaceTaken = true;
              return bound;
            }
            return { ...bound, run: async () => Promise.reject(new Error("D1 unavailable")) };
          },
        };
      },
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    const outcome = await takeCallSlot(flaky, WS_A, { global: 10, workspace: 10 });
    expect(outcome).toMatchObject({ ok: false, reason: "error" });
    expect(workspaceTaken).toBe(true);
    expect(await counter(`ws:${WS_A}`)).toBe(0);
    expect(await counter("global")).toBe(0);
  });

  it("a workspace at its cap never touches the app counter; the app cap reached gives the workspace slot back", async () => {
    await setCounter(`ws:${WS_A}`, 2);
    expect(await takeCallSlot(db, WS_A, { global: 10, workspace: 2 })).toMatchObject({ ok: false, reason: "cap_reached", scope: "workspace" });
    expect(await counter("global")).toBe(0);
    await setCounter("global", 10);
    expect(await takeCallSlot(db, WS_B, { global: 10, workspace: 2 })).toMatchObject({ ok: false, reason: "cap_reached", scope: "global" });
    expect(await counter(`ws:${WS_B}`)).toBe(0);
  });

  it("a cheap balance read comes first: a wallet that cannot cover the call gets 402 without touching the counter", async () => {
    const ai = new FakeAi();
    const charger = new FakeCharger();
    charger.balances.set(WS_A, 0);
    const res = await generate(appWith({ charger }), { prompt: PROMPT }, { AI: ai });
    expect(res.status).toBe(402);
    expect((await db.prepare("SELECT COUNT(*) AS n FROM ai_daily_call_counters").first<{ n: number }>())?.n).toBe(0);
    expect(ai.runs).toHaveLength(0);
  });

  it("a balance read that fails leaves the decision to the atomic reservation", async () => {
    const ai = new FakeAi();
    const charger = new FakeCharger();
    charger.balances.set(WS_A, 10);
    vi.spyOn(charger, "balanceMilli").mockRejectedValue(new Error("read failed"));
    expect((await generate(appWith({ charger }), { prompt: PROMPT }, { AI: ai })).status).toBe(200);
    charger.balances.set(WS_A, 0);
    const refused = await generate(appWith({ charger }), { prompt: PROMPT }, { AI: ai });
    expect(refused.status).toBe(402);
    expect(ai.runs).toHaveLength(1);
    expect(await counter(`ws:${WS_A}`)).toBe(1); // the refused call gave its slot back
  });

  it("each provider attempt takes its own slot: a fallback after a failure uses a second slot", async () => {
    const failing: LlmProviderAdapter = { name: "workers-ai", generate: async () => Promise.reject(new Error("upstream 500")) };
    const backup = {
      name: "backup",
      calls: 0,
      async generate() {
        this.calls += 1;
        return { text: "ok", promptTokens: 1, completionTokens: 1, modelUsed: DEFAULT_MODEL_ID };
      },
    };
    const charger = new FakeCharger();
    charger.balances.set(WS_A, 100);
    const res = await generate(appWith({ charger, adapters: [failing, backup], fallbackProviders: "backup" }), { prompt: PROMPT }, {});
    expect(res.status, res.text).toBe(200);
    expect(backup.calls).toBe(1);
    expect(await counter(`ws:${WS_A}`)).toBe(2);
    expect(await counter("global")).toBe(2);
  });

  it("no fallback when no slot is left for it: 502, and the failed attempt is refunded", async () => {
    const failing: LlmProviderAdapter = { name: "workers-ai", generate: async () => Promise.reject(new Error("upstream 500")) };
    const backup = {
      name: "backup",
      calls: 0,
      async generate() {
        this.calls += 1;
        return { text: "ok", promptTokens: 1, completionTokens: 1, modelUsed: DEFAULT_MODEL_ID };
      },
    };
    const charger = new FakeCharger();
    charger.balances.set(WS_A, 100);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await generate(
      appWith({ charger, adapters: [failing, backup], fallbackProviders: "backup", workspaceDailyCallCap: 1 }),
      { prompt: PROMPT },
      {},
    );
    expect(res.status).toBe(502);
    expect(backup.calls).toBe(0);
    expect(charger.paid(WS_A)).toBe(0);
    expect(await counter(`ws:${WS_A}`)).toBe(1);
  });

  it("never falls back after a timeout: the timed-out call may still be running", async () => {
    const ai = new FakeAi();
    ai.hang = true;
    const backup = {
      name: "backup",
      calls: 0,
      async generate() {
        this.calls += 1;
        return { text: "ok", promptTokens: 1, completionTokens: 1, modelUsed: DEFAULT_MODEL_ID };
      },
    };
    const charger = new FakeCharger();
    charger.balances.set(WS_A, 100);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await generate(
      appWith({ charger, adapters: [new WorkersAiAdapter(ai, { timeoutMs: 20 }), backup], fallbackProviders: "backup" }),
      { prompt: PROMPT },
      {},
    );
    expect(res.status).toBe(504);
    expect(backup.calls).toBe(0);
    expect(await counter(`ws:${WS_A}`)).toBe(1);
  });

  it("every way a call can be made goes through the caps: the service used directly is capped too", async () => {
    const ai = new FakeAi();
    const service = new LlmGatewayService(db, [new WorkersAiAdapter(ai)], "workers-ai", { billing: "none", workspaceDailyCallCap: 1 });
    expect((await service.complete(WS_A, USER, { prompt: PROMPT })).ok).toBe(true);
    const over = await service.complete(WS_A, USER, { prompt: PROMPT });
    expect(over).toMatchObject({ ok: false, code: 429, errorCode: "DAILY_CAP_REACHED" });
    expect(ai.runs).toHaveLength(1);
  });

  it("a request body cannot raise a cap, name a provider or skip billing", async () => {
    const ai = new FakeAi();
    const charger = new FakeCharger();
    charger.balances.set(WS_A, 100);
    const app = appWith({ charger, workspaceDailyCallCap: 1 });
    const body = { prompt: PROMPT, dailyCallCap: 1000, workspaceDailyCallCap: 1000, billing: "none", provider: "other", maxTokens: 10_000 };
    expect((await generate(app, body, { AI: ai })).status).toBe(200);
    expect((await generate(app, body, { AI: ai })).status).toBe(429);
    expect(ai.runs).toHaveLength(1);
    expect(charger.debits).toHaveLength(1);
  });
});

describe("WorkersAiAdapter (story 3.5)", () => {
  it("sends the prompt as a user message with max_tokens and reads { response, usage }", async () => {
    const ai = new FakeAi();
    const out = await new WorkersAiAdapter(ai).generate("hello", "@cf/x/y", { maxTokens: 32, temperature: 0.2 });
    expect(ai.runs).toEqual([{ model: "@cf/x/y", input: { messages: [{ role: "user", content: "hello" }], max_tokens: 32, temperature: 0.2 } }]);
    expect(out).toEqual({ text: "Hi there, nice to meet!", modelUsed: "@cf/x/y", promptTokens: 12, completionTokens: 8 });
  });

  it("never sends a call without maxTokens", async () => {
    const ai = new FakeAi();
    await expect(new WorkersAiAdapter(ai).generate("hello", "@cf/x/y")).rejects.toThrow(/maxTokens is required/);
    await expect(new WorkersAiAdapter(ai).generate("hello", "@cf/x/y", { maxTokens: 0 })).rejects.toThrow(/maxTokens is required/);
    expect(ai.runs).toHaveLength(0);
  });

  it("gives up after its time limit with a ProviderTimeoutError", async () => {
    const ai = new FakeAi();
    ai.hang = true;
    await expect(new WorkersAiAdapter(ai, { timeoutMs: 10 }).generate("hello", "@cf/x/y", { maxTokens: 8 })).rejects.toBeInstanceOf(ProviderTimeoutError);
  });

  it("reads OpenAI-style answers, passes usage on only when both counts are there, and refuses an answer with no text", () => {
    expect(readWorkersAiOutput({ choices: [{ message: { content: "hey" } }], usage: { prompt_tokens: 3, completion_tokens: 1 } }, "m")).toEqual({
      text: "hey",
      modelUsed: "m",
      promptTokens: 3,
      completionTokens: 1,
    });
    expect(readWorkersAiOutput({ response: "hey", usage: { prompt_tokens: 3 } }, "m")).toEqual({ text: "hey", modelUsed: "m" });
    expect(readWorkersAiOutput({ response: "hey", usage: { prompt_tokens: -1, completion_tokens: 2 } }, "m")).toEqual({ text: "hey", modelUsed: "m" });
    expect(() => readWorkersAiOutput({ response: 42 }, "m")).toThrow(ProviderEmptyAnswerError);
    expect(() => readWorkersAiOutput({ response: "" }, "m")).toThrow(ProviderEmptyAnswerError);
    expect(() => readWorkersAiOutput(null, "m")).toThrow(/no text/);
  });

  it("an error from Workers AI goes on as its class, code and a short hash, never its message", async () => {
    const ai = new FakeAi();
    ai.failWith = `upstream said: ${PROMPT} sk-LEAK`;
    const err = await new WorkersAiAdapter(ai).generate(PROMPT, "@cf/x/y", { maxTokens: 8 }).catch((e: unknown) => e as Error);
    expect((err as Error).message).toMatch(/^Workers AI error: Error #[0-9a-f]{12}$/);
    const coded = Object.assign(new Error("secret detail"), { code: 3040 });
    const failing: AiBindingLike = { run: async () => Promise.reject(coded) };
    const err2 = await new WorkersAiAdapter(failing).generate(PROMPT, "@cf/x/y", { maxTokens: 8 }).catch((e: unknown) => e as Error);
    expect((err2 as Error).message).toMatch(/^Workers AI error: Error code 3040 #[0-9a-f]{12}$/);
  });

  it("refuses a binding without run()", () => {
    expect(() => new WorkersAiAdapter({} as AiBindingLike)).toThrow(/AI binding/);
  });
});

// Story 6.9: workspaces that have never paid share one pool of the app's daily calls (`unpaidDailyCallCap`, by default
// 20% of dailyCallCap). Every row of the story's I/O matrix, through the real routes and a real (local) D1.
describe("the unpaid pool (story 6.9)", () => {
  const WS_C = "ws_cap_gamma";
  const WS_PAID = "ws_cap_paid";

  /** A charger for which every workspace in `unpaid` has never paid, with credit everywhere. */
  function chargerWith(unpaid: string[]): FakeCharger {
    const charger = new FakeCharger();
    for (const ws of [WS_A, WS_B, WS_C, WS_PAID, ...unpaid]) charger.balances.set(ws, 1000);
    for (const ws of unpaid) charger.unpaid.add(ws);
    return charger;
  }

  it("defaults to 20% of dailyCallCap, rounded down, at least 1, and 0 when dailyCallCap is 0", () => {
    expect(defaultUnpaidCallCap(DEFAULT_DAILY_CALL_CAP)).toBe(40);
    expect(defaultUnpaidCallCap(5_000)).toBe(1_000);
    expect(defaultUnpaidCallCap(10)).toBe(2);
    expect(defaultUnpaidCallCap(9)).toBe(1);
    expect(defaultUnpaidCallCap(4)).toBe(1);
    expect(defaultUnpaidCallCap(1)).toBe(1);
    expect(defaultUnpaidCallCap(0)).toBe(0);
    expect(checkUnpaidCap(undefined, 200)).toBe(40);
    expect(checkUnpaidCap(UNPAID_CAP_AUTO, 200)).toBe(40);
    expect(checkUnpaidCap(UNPAID_CAP_AUTO, 0)).toBe(0);
    expect(checkUnpaidCap(0, 200)).toBe(0);
    expect(checkUnpaidCap(200, 200)).toBe(200);
  });

  it("is checked like the other caps; a value above dailyCallCap is clamped to it with one warning, not refused at start", async () => {
    for (const bad of [-2, 1.5, 5_001, Number.NaN, "10"]) {
      expect(() => createAiRoutes({ unpaidDailyCallCap: bad as number }), String(bad)).toThrow(/unpaidDailyCallCap/);
    }
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(checkUnpaidCap(11, 10)).toBe(10);
    expect(checkUnpaidCap(1, 0)).toBe(0);
    expect(() => createAiRoutes({ dailyCallCap: 10, unpaidDailyCallCap: 11 })).not.toThrow();
    expect(() => new LlmGatewayService(db, [], undefined, { dailyCallCap: 5, unpaidDailyCallCap: 6 })).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/unpaidDailyCallCap \(11\) is more than dailyCallCap \(10\); using 10/));
    expect(() => createAiRoutes({ dailyCallCap: 5_000, unpaidDailyCallCap: 5_000 })).not.toThrow();
    expect(() => createAiRoutes({ dailyCallCap: 0, unpaidDailyCallCap: UNPAID_CAP_AUTO })).not.toThrow();
    const manifest = (await import("../brick.manifest.json")).default as {
      settings: Record<string, { min?: number; max?: number; default?: unknown }>;
      worker: { routes: Array<{ options: Record<string, unknown> }> };
    };
    expect(manifest.settings.unpaidDailyCallCap).toMatchObject({ min: -1, max: 5_000, default: UNPAID_CAP_AUTO });
    expect(manifest.worker.routes[0]!.options.unpaidDailyCallCap).toEqual({ $setting: "unpaidDailyCallCap" });
    // Paid status comes from the charger an assembled app wires with billing "wallet"; no other option needs a provider.
    expect(manifest.worker.routes[0]!.options.paidLookup).toBeUndefined();
  });

  it("unpaid workspaces that use up the pool get 429 DAILY_CAP_REACHED; a paid workspace still gets its calls", async () => {
    const ai = new FakeAi();
    const charger = chargerWith([WS_A, WS_B]);
    const options = { charger, dailyCallCap: 10, unpaidDailyCallCap: 2 };
    expect((await generate(appWith(options, WS_A), { prompt: PROMPT }, { AI: ai })).status).toBe(200);
    expect((await generate(appWith(options, WS_B), { prompt: PROMPT }, { AI: ai })).status).toBe(200);
    for (const ws of [WS_A, WS_B]) {
      const over = await generate(appWith(options, ws), { prompt: PROMPT }, { AI: ai });
      expect(over.status, over.text).toBe(429);
      expect(over.json.code).toBe("DAILY_CAP_REACHED");
      expect(over.json).toMatchObject({ scope: "unpaid", resetAt: nextUtcDay() });
      expect(over.json.error).toMatch(/have not paid/);
    }
    expect(ai.runs).toHaveLength(2);
    expect(charger.debits).toHaveLength(2);
    // A refused call holds no workspace or app slot: both were given back (or never taken).
    expect(await counter("unpaid")).toBe(2);
    expect(await counter(`ws:${WS_A}`)).toBe(1);
    expect(await counter("global")).toBe(2);
    // Paid workspaces use the app's pool only: they are unaffected until the global cap.
    for (let i = 0; i < 8; i += 1) expect((await generate(appWith(options, WS_PAID), { prompt: PROMPT }, { AI: ai })).status).toBe(200);
    expect(await counter("unpaid")).toBe(2);
    expect(await counter("global")).toBe(10);
    const full = await generate(appWith(options, WS_PAID), { prompt: PROMPT }, { AI: ai });
    expect(full.status).toBe(429);
    expect(full.json.error).toMatch(/The app's daily limit/);
    expect(ai.runs).toHaveLength(10);
  });

  it("unpaid calls also take an app slot: the global cap holds them even with room in the pool", async () => {
    const ai = new FakeAi();
    const charger = chargerWith([WS_A]);
    await setCounter("global", 5);
    const res = await generate(appWith({ charger, dailyCallCap: 5, unpaidDailyCallCap: 5 }), { prompt: PROMPT }, { AI: ai });
    expect(res.status).toBe(429);
    expect(res.json.error).toMatch(/The app's daily limit/);
    const slot = await takeCallSlot(db, WS_A, { global: 5, workspace: 5, unpaid: 2 });
    expect(slot).toMatchObject({ ok: false, reason: "cap_reached", scope: "global" });
    // The refused call gave back its workspace and unpaid slots.
    expect(await counter("unpaid")).toBe(0);
    expect(await counter(`ws:${WS_A}`)).toBe(0);
    expect(ai.runs).toHaveLength(0);
  });

  it("a workspace that pays (a verified payment) uses only the global pool from then on", async () => {
    const ai = new FakeAi();
    const charger = chargerWith([WS_A]);
    const options = { charger, dailyCallCap: 10, unpaidDailyCallCap: 1 };
    expect((await generate(appWith(options), { prompt: PROMPT }, { AI: ai })).status).toBe(200);
    expect((await generate(appWith(options), { prompt: PROMPT }, { AI: ai })).status).toBe(429);
    charger.unpaid.delete(WS_A); // the wallet now has a paid row for it
    expect((await generate(appWith(options), { prompt: PROMPT }, { AI: ai })).status).toBe(200);
    expect((await generate(appWith(options), { prompt: PROMPT }, { AI: ai })).status).toBe(200);
    expect(await counter("unpaid")).toBe(1);
    expect(await counter("global")).toBe(3);
  });

  it("N concurrent unpaid calls with an unpaid cap of N-2: exactly N-2 reach the model", async () => {
    const N = 8;
    const ai = new FakeAi();
    let release!: () => void;
    ai.gate = new Promise<void>((resolve) => (release = resolve));
    const workspaces = Array.from({ length: N }, (_, i) => `ws_unpaid_${i}`);
    const charger = chargerWith(workspaces);
    const settled: number[] = [];
    const calls = workspaces.map((ws) =>
      generate(appWith({ charger, dailyCallCap: 100, unpaidDailyCallCap: N - 2 }, ws), { prompt: PROMPT }, { AI: ai }).then((r) => {
        settled.push(r.status);
        return r;
      }),
    );
    for (let i = 0; i < 400 && ai.runs.length + settled.length < N; i += 1) await new Promise((r) => setTimeout(r, 5));
    expect(ai.runs).toHaveLength(N - 2);
    expect(settled).toEqual([429, 429]);
    release();
    const results = await Promise.all(calls);
    expect(results.map((r) => r.status).sort()).toEqual([...Array(N - 2).fill(200), 429, 429]);
    expect(await counter("unpaid")).toBe(N - 2);
    expect(await counter("global")).toBe(N - 2);
    expect(charger.debits).toHaveLength(N - 2);
  });

  it("dailyCallCap 0 refuses everything; an unpaid cap of 0 refuses unpaid workspaces only", async () => {
    const ai = new FakeAi();
    const charger = chargerWith([WS_A]);
    for (const ws of [WS_A, WS_PAID]) {
      const res = await generate(appWith({ charger, dailyCallCap: 0 }, ws), { prompt: PROMPT }, { AI: ai });
      expect(res.status, res.text).toBe(429);
    }
    expect((await db.prepare("SELECT COUNT(*) AS n FROM ai_daily_call_counters").first<{ n: number }>())?.n).toBe(0);
    const refused = await generate(appWith({ charger, dailyCallCap: 10, unpaidDailyCallCap: 0 }, WS_A), { prompt: PROMPT }, { AI: ai });
    expect(refused.status).toBe(429);
    expect(refused.json.error).toMatch(/have not paid/);
    expect((await db.prepare("SELECT COUNT(*) AS n FROM ai_daily_call_counters").first<{ n: number }>())?.n).toBe(0);
    expect((await generate(appWith({ charger, dailyCallCap: 10, unpaidDailyCallCap: 0 }, WS_PAID), { prompt: PROMPT }, { AI: ai })).status).toBe(200);
    expect(ai.runs).toHaveLength(1);
  });

  it("a clamped pool equals the app's cap, so there is no separate unpaid pool", async () => {
    const ai = new FakeAi();
    const charger = chargerWith([WS_A]);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (let i = 0; i < 3; i += 1)
      expect((await generate(appWith({ charger, dailyCallCap: 3, unpaidDailyCallCap: 9 }), { prompt: PROMPT }, { AI: ai })).status).toBe(200);
    expect((await generate(appWith({ charger, dailyCallCap: 3, unpaidDailyCallCap: 9 }), { prompt: PROMPT }, { AI: ai })).status).toBe(429);
    expect(charger.hasPaidCalls).toBe(0);
    expect(await counter("unpaid")).toBe(0);
  });

  it("with no paid lookup configured (a wallet older than credit-wallet 2.1.0, or billing none), the split is off: the app's whole cap", async () => {
    const ai = new FakeAi();
    const full = chargerWith([]);
    // The same wallet, minus hasPaid: an older credit-wallet.
    const older: CreditCharger = {
      balanceMilli: (d, ws) => full.balanceMilli(d, ws),
      debit: (d, ws, m, k) => full.debit(d, ws, m, k),
      refund: (d, ws, m, k, a) => full.refund(d, ws, m, k, a),
      settled: (d, ws, k) => full.settled(d, ws, k),
    };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (let i = 0; i < 3; i += 1) {
      expect((await generate(appWith({ charger: older, dailyCallCap: 10, unpaidDailyCallCap: 1 }, WS_PAID), { prompt: PROMPT }, { AI: ai })).status).toBe(200);
    }
    // Billing none with no lookup at all: the same.
    for (let i = 0; i < 3; i += 1) {
      expect((await generate(appWith({ billing: "none", dailyCallCap: 10, unpaidDailyCallCap: 1 }, WS_C), { prompt: PROMPT }, { AI: ai })).status).toBe(200);
    }
    expect(ai.runs).toHaveLength(6);
    expect(await counter("unpaid")).toBe(0);
    expect(await counter("global")).toBe(6);
  });

  it("a configured lookup that fails or answers anything but a boolean counts as unpaid (fail closed)", async () => {
    const ai = new FakeAi();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = { hasPaid: async () => Promise.reject(new Error("no such column: paid")) };
    const options = { billing: "none" as const, paidLookup: failing, dailyCallCap: 10, unpaidDailyCallCap: 1 };
    expect((await generate(appWith(options), { prompt: PROMPT }, { AI: ai })).status).toBe(200);
    expect((await generate(appWith(options), { prompt: PROMPT }, { AI: ai })).status).toBe(429);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/reading whether the workspace has paid failed/), "no such column: paid");
    const truthy = { hasPaid: async () => "yes" as unknown as boolean };
    expect((await generate(appWith({ ...options, paidLookup: truthy }, WS_B), { prompt: PROMPT }, { AI: ai })).status).toBe(429);
    expect(ai.runs).toHaveLength(1);
  });

  it("with billing none, a host-passed paid lookup (credit-wallet's walletCharger) still lets paid workspaces past the pool", async () => {
    const ai = new FakeAi();
    const lookup = chargerWith([WS_A]);
    const options = { billing: "none" as const, paidLookup: lookup, dailyCallCap: 10, unpaidDailyCallCap: 1 };
    expect((await generate(appWith(options, WS_A), { prompt: PROMPT }, { AI: ai })).status).toBe(200);
    expect((await generate(appWith(options, WS_A), { prompt: PROMPT }, { AI: ai })).status).toBe(429);
    expect((await generate(appWith(options, WS_PAID), { prompt: PROMPT }, { AI: ai })).status).toBe(200);
    expect(lookup.debits).toHaveLength(0); // never charged: billing is none
    // The paid lookup wins over the charger when both are given.
    const charger = chargerWith([]);
    const both = await generate(appWith({ charger, paidLookup: lookup, dailyCallCap: 10, unpaidDailyCallCap: 1 }, WS_A), { prompt: PROMPT }, { AI: ai });
    expect(both.status).toBe(429);
    expect(charger.hasPaidCalls).toBe(0);
  });

  it("a pool as large as the app's cap can never refuse first, so the lookup is skipped", async () => {
    const ai = new FakeAi();
    const charger = chargerWith([WS_A]);
    expect((await generate(appWith({ charger, dailyCallCap: 3, unpaidDailyCallCap: 3 }), { prompt: PROMPT }, { AI: ai })).status).toBe(200);
    expect(charger.hasPaidCalls).toBe(0);
    expect(await counter("unpaid")).toBe(0);
  });

  it("a fallback attempt of an unpaid workspace takes an unpaid slot too, and is not tried when the pool is empty", async () => {
    const failing: LlmProviderAdapter = { name: "workers-ai", generate: async () => Promise.reject(new Error("upstream 500")) };
    const backup = {
      name: "backup",
      calls: 0,
      async generate() {
        this.calls += 1;
        return { text: "ok", promptTokens: 1, completionTokens: 1, modelUsed: DEFAULT_MODEL_ID };
      },
    };
    const charger = chargerWith([WS_A]);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const options = { charger, adapters: [failing, backup], fallbackProviders: "backup", dailyCallCap: 10 };
    expect((await generate(appWith({ ...options, unpaidDailyCallCap: 2 }), { prompt: PROMPT }, {})).status).toBe(200);
    expect(backup.calls).toBe(1);
    expect(await counter("unpaid")).toBe(2);
    expect((await generate(appWith({ ...options, unpaidDailyCallCap: 3 }), { prompt: PROMPT }, {})).status).toBe(502);
    expect(backup.calls).toBe(1);
    expect(await counter("unpaid")).toBe(3);
  });
});
