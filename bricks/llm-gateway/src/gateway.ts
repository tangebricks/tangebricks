import type { D1Like } from "@tangebricks/sdk";
import { MILLI_PER_CREDIT, isProductionEnvironment, scoped } from "@tangebricks/sdk";
import { DEFAULT_DAILY_CALL_CAP, DEFAULT_WORKSPACE_DAILY_CALL_CAP, checkCap, checkUnpaidCap, giveBackCallSlot, takeCallSlot } from "./caps.ts";
import type { CallCaps, CallSlot, SlotOutcome } from "./caps.ts";
import { SpendLimits, spendResetAt } from "./spend.ts";
import type { CallSpend, SpendOptions, SpendRefusal, SpendScope } from "./spend.ts";
import { ProviderEmptyAnswerError, ProviderTimeoutError } from "./workers-ai.ts";

export interface TemplateRecord {
  id: string;
  workspace_id: string;
  name: string;
  template_text: string;
  default_model: string;
  temperature: number;
  created_at: string;
}

export interface GenerationLogRecord {
  id: string;
  workspace_id: string;
  user_id: string;
  provider: string;
  model: string;
  prompt_tokens: number;
  completion_tokens: number;
  cost_credits: number;
  latency_ms: number;
  /** Story 1.13 (migration 0002); see BillingStatus. */
  billing_status: BillingStatus;
  /** Story 14.6 (migration 0004): the estimated cost to the app's owner in micro-units; absent or null when unpriced. */
  cost_micro?: number | null;
  created_at: string;
}

/**
 * Story 1.13: what happened to a generation's money (billing "wallet"), or not_billed.
 *   reserved        the call's maximum is held and the call has not finished. A row still reserved well after the
 *                   request time limit is a cancelled or crashed call: cost_credits is held and must be reconciled;
 *   charged         the text was returned; the wallet paid the actual cost (cost_credits) and got the rest back;
 *   refund_failed   the text was returned, but returning the unused part failed; cost_credits is the whole reservation;
 *   refunded        no text (every provider failed); the whole reservation was returned, cost_credits is 0;
 *   billing_failed  no text, and money may still be held: the reservation could not be returned, or it is unknown
 *                   whether it was taken. cost_credits is what is held as far as is known;
 *   not_billed      billing "none", and rows written before 1.13.
 * getUsageStats counts charged, refund_failed and not_billed rows only.
 */
export type BillingStatus = "reserved" | "charged" | "refund_failed" | "refunded" | "billing_failed" | "not_billed";

/** Story 1.13: a model the app allows, with its price in credits per 1000 prompt and completion tokens. */
export interface ModelRate {
  id: string;
  promptCreditsPer1k: number;
  completionCreditsPer1k: number;
}

export type ChargeOutcome = { ok: true } | { ok: false; code: string };

/**
 * Story 1.13: how a generation is paid for. The assembler hands llm-gateway credit-wallet's `walletCharger` through a
 * `$capability` route option; llm-gateway never imports credit-wallet. Structurally compatible with credit-wallet's
 * `WalletCharger`. `debit` and `refund` are atomic and idempotent per (workspace, key). Story 2.5: the charger speaks
 * thousandths of a credit (`milli`); this gateway prices in whole credits and multiplies by 1000 at the call. `refund`
 * returns at most what the debit under `againstKey` took, and nothing (code NOTHING_TO_REFUND) if that debit is not
 * recorded. `settled` reports the ledger entry under a key, or null.
 */
export interface CreditCharger extends PaidStatusLookup {
  /** `neededMilli`: the wallet first adds credits that are due when the balance is below it. An older wallet ignores it. */
  balanceMilli(db: D1Like, workspaceId: string, neededMilli?: number): Promise<number>;
  debit(db: D1Like, workspaceId: string, milli: number, idempotencyKey: string, reason: string, userId?: string): Promise<ChargeOutcome>;
  refund(db: D1Like, workspaceId: string, milli: number, idempotencyKey: string, againstKey: string, reason: string, userId?: string): Promise<ChargeOutcome>;
  settled(db: D1Like, workspaceId: string, idempotencyKey: string): Promise<{ milli: number } | null>;
}

/**
 * Story 6.9: how the gateway learns whether a workspace has ever paid. credit-wallet's `walletCharger` (2.1.0 and later)
 * has `hasPaid`: true once a verified payment has been applied to the workspace. Optional, because an older wallet does
 * not have it (R11). Review M2: with no lookup at all (billing "none", a charger without `hasPaid`, an older wallet) the
 * split is off and every workspace uses the app's whole cap (warned once). A configured lookup that fails or answers
 * anything but a boolean counts the workspace as never paid (fail closed).
 */
export interface PaidStatusLookup {
  hasPaid?(db: D1Like, workspaceId: string): Promise<boolean>;
}

export type BillingMode = "wallet" | "none";

/**
 * Story 3.5: the default model allowlist holds exactly one small, cheap Workers AI text model, IBM Granite 4.0 H Micro
 * (the cheapest current Workers AI text model; the small Llama 3.x models are deprecated), at 0.1 credits per 1000
 * prompt tokens and 0.5 per 1000 completion tokens.
 */
export const DEFAULT_MODEL_ID = "@cf/ibm-granite/granite-4.0-h-micro";
export const DEFAULT_MODELS = `${DEFAULT_MODEL_ID}:0.1:0.5`;
/** The default hard ceiling for a call's maxTokens (story 3.5: 256). A request asking for more is clamped to it. */
export const DEFAULT_MAX_TOKENS_CAP = 256;
/** The longest client Idempotency-Key. */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_.:-]{1,128}$/;
/** The longest prompt, typed or hydrated from a template, in characters. */
export const MAX_PROMPT_CHARS = 65536;
/** The most {{placeholders}} a template may contain. */
export const MAX_TEMPLATE_PLACEHOLDERS = 256;
/** Tokens added to every prompt's estimate for the provider's own framing (role markers, BOS/EOS and the like). */
export const PROMPT_TOKEN_OVERHEAD = 16;
/** At most this many configured fallback providers after the primary one. */
export const MAX_FALLBACK_PROVIDERS = 3;
/** What a client is told when every provider failed. The provider's own message is only logged, with the correlation id. */
export const PROVIDER_ERROR_MESSAGE = "The AI provider could not complete the request";
/** Story 3.5: what a client is told when the provider did not answer in time (504 PROVIDER_TIMEOUT). */
export const PROVIDER_TIMEOUT_MESSAGE = "The AI provider did not answer in time";

// A model id may look like gpt-4o-mini, @cf/meta/llama-3.1-8b-instruct or vendor:model:tag.
const MODEL_ID = /^[A-Za-z0-9@][A-Za-z0-9@._/:-]{0,63}$/;
// At most 999999 credits per 1000 tokens, with up to six decimals.
const RATE = /^\d{1,6}(?:\.\d{1,6})?$/;
const MAX_RATE = 999_999.999999;
const PROVIDER_NAME = /^[A-Za-z0-9_-]{1,30}$/;

/**
 * Parses the `models` setting: comma-separated `id:promptCreditsPer1k:completionCreditsPer1k` entries, for example
 * `gpt-4o-mini:1:2,@cf/meta/llama-3.1-8b-instruct:0.5:1`. Each entry is read from the right: the last two fields are
 * the rates and everything before them is the id, so an id may contain ":". The first entry is the default model. A
 * model listed twice keeps its first price. An array of ModelRate is checked the same way. Throws on anything else; in
 * an assembled app the manifest's setting pattern refuses a malformed value at assembly, before this runs.
 */
export function parseModelRates(spec: string | readonly ModelRate[]): ModelRate[] {
  const entries: ModelRate[] =
    typeof spec === "string"
      ? spec
          .split(",")
          .map((part) => part.trim())
          .filter((part) => part.length > 0)
          .map((part) => {
            const fields = part.split(":");
            const completion = fields.pop();
            const prompt = fields.pop();
            const id = fields.join(":");
            if (fields.length === 0 || prompt === undefined || completion === undefined || !RATE.test(prompt) || !RATE.test(completion)) {
              throw new Error(`llm-gateway: models entry "${part}" must be id:promptCreditsPer1k:completionCreditsPer1k`);
            }
            return { id, promptCreditsPer1k: Number(prompt), completionCreditsPer1k: Number(completion) };
          })
      : spec.map((m) => ({ id: m.id, promptCreditsPer1k: m.promptCreditsPer1k, completionCreditsPer1k: m.completionCreditsPer1k }));
  if (entries.length === 0) throw new Error("llm-gateway: models must list at least one model");
  const unique: ModelRate[] = [];
  for (const m of entries) {
    if (typeof m.id !== "string" || !MODEL_ID.test(m.id)) throw new Error(`llm-gateway: model id "${String(m.id)}" is not allowed`);
    for (const rate of [m.promptCreditsPer1k, m.completionCreditsPer1k]) {
      if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0 || rate > MAX_RATE) {
        throw new Error(`llm-gateway: model "${m.id}" needs credit rates from 0 to 999999`);
      }
    }
    if (!unique.some((u) => u.id === m.id)) unique.push(m);
  }
  return unique;
}

/**
 * The app-configured fallback providers: comma-separated (or a list), trimmed, without the primary provider or
 * repeats, at most MAX_FALLBACK_PROVIDERS. Throws on a bad name or too many. Requests can never add one (story 1.13).
 */
export function parseFallbackProviders(spec: string | readonly string[] | undefined, primary: string | undefined): string[] {
  const names = (typeof spec === "string" ? spec.split(",") : [...(spec ?? [])]).map((n) => String(n).trim()).filter((n) => n.length > 0);
  const chain: string[] = [];
  for (const name of names) {
    if (!PROVIDER_NAME.test(name)) throw new Error(`llm-gateway: fallback provider "${name}" is not a valid provider name`);
    if (name !== primary && !chain.includes(name)) chain.push(name);
  }
  if (chain.length > MAX_FALLBACK_PROVIDERS) throw new Error(`llm-gateway: at most ${MAX_FALLBACK_PROVIDERS} fallback providers`);
  return chain;
}

const utf8 = new TextEncoder();
const PLACEHOLDER = /\{\{?\$?([\w.-]+)\}?\}/g;

/**
 * The reservation's prompt-token estimate: the prompt's UTF-8 length in bytes plus PROMPT_TOKEN_OVERHEAD. A byte-level
 * BPE token covers at least one byte, so this is meant as an upper estimate. Billing is capped at it: prompt tokens a
 * provider reports beyond it are not billed.
 */
export function maxPromptTokens(text: string): number {
  return utf8.encode(text).length + PROMPT_TOKEN_OVERHEAD;
}

/**
 * Fills {{key}} / {{$key}} placeholders, stopping (null) as soon as the result would pass `maxChars`, before the long
 * string is built.
 */
export function hydrateBounded(templateText: string, variables: Record<string, string>, maxChars: number): string | null {
  const parts: string[] = [];
  let length = 0;
  let last = 0;
  for (const match of templateText.matchAll(PLACEHOLDER)) {
    const key = match[1]!;
    const value = Object.prototype.hasOwnProperty.call(variables, key) ? String(variables[key]) : match[0];
    const literal = templateText.slice(last, match.index);
    length += literal.length + value.length;
    if (length > maxChars) return null;
    parts.push(literal, value);
    last = match.index! + match[0].length;
  }
  const tail = templateText.slice(last);
  if (length + tail.length > maxChars) return null;
  parts.push(tail);
  return parts.join("");
}

/** Credits for a call: ceil(prompt*p/1000 + completion*c/1000), at least 1. Rounded to 6 places first, so 2.0000000001 is 2. */
export function costInCredits(rate: ModelRate, promptTokens: number, completionTokens: number): number {
  const exact = (promptTokens * rate.promptCreditsPer1k + completionTokens * rate.completionCreditsPer1k) / 1000;
  return Math.max(1, Math.ceil(Math.round(exact * 1e6) / 1e6));
}

export interface LlmResult {
  text: string;
  provider: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  costCredits: number;
  latencyMs: number;
  /** True when costCredits was taken from the workspace wallet; false with billing "none". */
  billed: boolean;
}

export type CompleteErrorCode =
  | "NOT_CONFIGURED"
  | "PROVIDER_ERROR"
  | "PROVIDER_TIMEOUT"
  | "DAILY_CAP_REACHED"
  | "DAILY_CAP_UNAVAILABLE"
  | "SPEND_CAP_REACHED"
  | "SPEND_CAP_UNAVAILABLE"
  | "MODEL_PRICE_UNKNOWN"
  | "IDEMPOTENCY_KEY_REUSED"
  | "INVALID_IDEMPOTENCY_KEY"
  | "BILLING_NOT_CONFIGURED"
  | "INSUFFICIENT_CREDITS"
  | "MODEL_NOT_ALLOWED"
  | "INVALID_MAX_TOKENS"
  | "PROMPT_TOO_LONG"
  | "TOO_MANY_PLACEHOLDERS"
  | "INTERNAL_ERROR";

/**
 * What complete() answers. Story 3.5: a refused replay carries the original call's `logId`; a failed call that was
 * still charged (its attempt may have been paid for by the account) says how much in `chargedCredits`. A call
 * refused by a daily cap, on calls or in money, says whose cap it is (`scope`) and when the day's count starts again (`resetAt`).
 */
export type CompleteOutcome =
  | { ok: true; result: LlmResult }
  | {
      ok: false;
      error: string;
      code: number;
      errorCode?: CompleteErrorCode;
      correlationId?: string;
      logId?: string;
      chargedCredits?: number;
      scope?: SpendScope | "unpaid";
      resetAt?: string;
    };

/** Story 3.5: the largest maxTokens ceiling an app may set. */
export const MAX_MAX_TOKENS_CAP = 4096;

/** Checks a maxTokens ceiling: a whole number from 1 to MAX_MAX_TOKENS_CAP. */
export function checkMaxTokensCap(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > MAX_MAX_TOKENS_CAP) {
    throw new Error(`llm-gateway: maxTokens must be a whole number from 1 to ${MAX_MAX_TOKENS_CAP}`);
  }
  return value;
}

export interface LlmGatewayOptions {
  environment?: string;
  /** Default "wallet": every generation is paid for through `charger`, and without one generation answers 503. */
  billing?: BillingMode;
  charger?: CreditCharger;
  /** The model allowlist with prices (see parseModelRates); the first is the default model. Default DEFAULT_MODELS. */
  models?: string | readonly ModelRate[];
  /** The hard ceiling for maxTokens: a request asking for more is clamped to it; one asking for none gets it. Default 256. */
  maxTokensCap?: number;
  /** Story 3.5: model calls per UTC day for the whole app (0 turns generation off). Default 200. */
  dailyCallCap?: number;
  /** Story 3.5: model calls per UTC day for one workspace (0 turns generation off). Default 50. */
  workspaceDailyCallCap?: number;
  /**
   * Story 6.9: model calls per UTC day shared by every workspace that has never paid. Absent or -1: 20% of
   * dailyCallCap (at least 1, 0 when dailyCallCap is 0). A value above dailyCallCap is clamped to it.
   */
  unpaidDailyCallCap?: number;
  /** Story 6.9: where `hasPaid` is read; default the charger. See PaidStatusLookup. */
  paidLookup?: PaidStatusLookup;
  /** Providers tried, in order, after the primary one fails (see parseFallbackProviders). */
  fallbackProviders?: string | readonly string[];
  /** Story 14.6: model prices and daily caps in money (see spend.ts). Default: no prices and no money cap. */
  spend?: SpendOptions;
}

/**
 * What a provider returns. Story 3.5: token counts are optional; when a provider does not report them, the call is
 * billed at its reservation (the worst case).
 */
export interface ProviderOutput {
  text: string;
  promptTokens?: number;
  completionTokens?: number;
  modelUsed: string;
}

export interface LlmProviderAdapter {
  name: string;
  generate(prompt: string, model: string, options?: { temperature?: number; maxTokens?: number }): Promise<ProviderOutput>;
}

/**
 * TEST-ONLY adapter: it returns made-up text. Never registered by default (story 0.9, A5); a test injects
 * it through `customProviders` / `createAiRoutes({ adapters })`.
 */
export class MockLlmAdapter implements LlmProviderAdapter {
  readonly name: string;
  shouldFail: boolean;

  constructor(name = "mock", shouldFail = false) {
    this.name = name;
    this.shouldFail = shouldFail;
  }

  async generate(prompt: string, model: string): Promise<{ text: string; promptTokens: number; completionTokens: number; modelUsed: string }> {
    if (this.shouldFail) {
      throw new Error(`Provider ${this.name} temporarily unavailable (rate_limit_exceeded)`);
    }
    const promptTokens = Math.max(1, Math.ceil(prompt.length / 4));
    const responseText = `[${this.name}:${model}] response to: ${prompt.substring(0, 50)}`;
    const completionTokens = Math.max(1, Math.ceil(responseText.length / 4));

    return {
      text: responseText,
      promptTokens,
      completionTokens,
      modelUsed: model,
    };
  }
}

export class LlmGatewayService {
  private readonly providers: Map<string, LlmProviderAdapter>;
  private readonly billing: BillingMode;
  private readonly charger: CreditCharger | undefined;
  private readonly models: ModelRate[];
  private readonly maxTokensCap: number;
  private readonly db: D1Like;
  private readonly defaultProvider: string | undefined;
  private readonly fallbackProviders: string[];
  private readonly caps: { global: number; workspace: number; unpaid: number };
  private readonly paidLookup: PaidStatusLookup | undefined;
  private readonly spend: SpendLimits;

  constructor(db: D1Like, customProviders?: LlmProviderAdapter[], defaultProvider?: string, options: LlmGatewayOptions = {}) {
    this.db = db;
    this.defaultProvider = defaultProvider;
    const billing = options.billing ?? "wallet";
    if (billing !== "wallet" && billing !== "none") throw new Error(`llm-gateway: billing must be "wallet" or "none"`);
    this.billing = billing;
    this.charger = options.charger;
    this.models = parseModelRates(options.models ?? DEFAULT_MODELS);
    this.maxTokensCap = checkMaxTokensCap(options.maxTokensCap ?? DEFAULT_MAX_TOKENS_CAP);
    const global = checkCap(options.dailyCallCap ?? DEFAULT_DAILY_CALL_CAP, "dailyCallCap");
    this.caps = {
      global,
      workspace: checkCap(options.workspaceDailyCallCap ?? DEFAULT_WORKSPACE_DAILY_CALL_CAP, "workspaceDailyCallCap"),
      unpaid: checkUnpaidCap(options.unpaidDailyCallCap, global),
    };
    this.paidLookup = options.paidLookup ?? options.charger;
    this.spend = new SpendLimits(options.spend);
    this.fallbackProviders = parseFallbackProviders(options.fallbackProviders, defaultProvider);
    // Story 0.9 (A5): no adapter is registered unless one is passed in. With none, generation answers
    // 503 NOT_CONFIGURED; it never falls back to mock text. In production the test-only mock is refused.
    this.providers = new Map();
    const production = isProductionEnvironment(options.environment);
    for (const p of customProviders ?? []) {
      if (production && p instanceof MockLlmAdapter) continue;
      this.providers.set(p.name, p);
    }
  }

  /** The default model: the first one on the allowlist. */
  get defaultModel(): string {
    return this.models[0]!.id;
  }

  /**
   * Registers a prompt template for a workspace. Without a default model it gets the app's default model.
   */
  async createTemplate(
    workspaceId: string,
    nameRaw: string,
    templateTextRaw: string,
    defaultModelRaw?: string,
    temperature = 0.7,
  ): Promise<{ ok: true; template: TemplateRecord } | { ok: false; error: string; code: number; errorCode?: "MODEL_NOT_ALLOWED" | "TOO_MANY_PLACEHOLDERS" }> {
    const name = nameRaw.trim();
    if (!name || name.length > 100) {
      return { ok: false, error: "Template name must be between 1 and 100 characters", code: 400 };
    }

    const templateText = templateTextRaw.trim();
    if (!templateText || templateText.length > MAX_PROMPT_CHARS) {
      return { ok: false, error: `Template text must be between 1 and ${MAX_PROMPT_CHARS} characters`, code: 400 };
    }
    // Story 1.13: each placeholder can be filled with a long value, so their number is bounded too.
    let placeholders = 0;
    for (const _ of templateText.matchAll(PLACEHOLDER)) {
      placeholders += 1;
      if (placeholders > MAX_TEMPLATE_PLACEHOLDERS) {
        return { ok: false, error: `A template may contain at most ${MAX_TEMPLATE_PLACEHOLDERS} placeholders`, code: 400, errorCode: "TOO_MANY_PLACEHOLDERS" };
      }
    }

    // Story 1.13: a template's default model must be on the allowlist (it is checked again when the template is used).
    const defaultModel = defaultModelRaw ?? this.defaultModel;
    if (!this.rateFor(defaultModel)) {
      return { ok: false, error: `Model "${defaultModel}" is not allowed`, code: 400, errorCode: "MODEL_NOT_ALLOWED" };
    }

    const id = `tmpl_${crypto.randomUUID().replace(/-/g, "")}`;
    const now = new Date().toISOString();

    await scoped(this.db, workspaceId).insert("ai_prompt_templates", {
      id,
      name,
      template_text: templateText,
      default_model: defaultModel,
      temperature,
      created_at: now,
    });

    return {
      ok: true,
      template: {
        id,
        workspace_id: workspaceId,
        name,
        template_text: templateText,
        default_model: defaultModel,
        temperature,
        created_at: now,
      },
    };
  }

  /**
   * Retrieves a template by ID scoped to workspace.
   */
  async getTemplate(workspaceId: string, templateId: string): Promise<TemplateRecord | null> {
    return scoped(this.db, workspaceId).first<TemplateRecord>("ai_prompt_templates", "id = ?", [templateId]);
  }

  /**
   * Lists prompt templates in a workspace.
   */
  async listTemplates(workspaceId: string): Promise<TemplateRecord[]> {
    return scoped(this.db, workspaceId).select<TemplateRecord>("ai_prompt_templates", undefined, [], { orderBy: "created_at DESC" });
  }

  /**
   * Hydrates template placeholders {{key}} or {{$key}} with variable values (no length bound; generation uses
   * hydrateBounded).
   */
  hydrateTemplate(templateText: string, variables: Record<string, string> = {}): string {
    return hydrateBounded(templateText, variables, Number.POSITIVE_INFINITY)!;
  }

  /** The allowlisted model with this id, if any. */
  rateFor(model: string): ModelRate | undefined {
    return this.models.find((m) => m.id === model);
  }

  /** The adapter registered under a provider name. A method, not an inline map lookup, so a test can stand in a fake provider. */
  adapterFor(name: string): LlmProviderAdapter | undefined {
    return this.providers.get(name);
  }

  /**
   * Executes LLM generation with multi-provider fallback, billing, and D1 telemetry logging.
   *
   * Story 1.13 and 3.5, in this order:
   *   1. the model must be on the allowlist (400 MODEL_NOT_ALLOWED), maxTokens a whole number of 1 or more (400; above
   *      the ceiling it is clamped to the ceiling), an Idempotency-Key well formed (400) and the prompt, typed or
   *      hydrated, at most MAX_PROMPT_CHARS (400 PROMPT_TOO_LONG; hydration stops as soon as it passes the limit);
   *   2. one of the app-configured providers (the primary, then its configured fallbacks) must be connected
   *      (503 NOT_CONFIGURED); a request cannot name providers;
   *   3. with billing "wallet" a charger must be wired (503 BILLING_NOT_CONFIGURED);
   *   3a. story 3.5: an Idempotency-Key is claimed for the workspace (a repeat gets 409 IDEMPOTENCY_KEY_REUSED), then one
   *      slot of today's global and workspace call caps is taken atomically (429 DAILY_CAP_REACHED; a storage error
   *      refuses the call, 503 DAILY_CAP_UNAVAILABLE). A call refused before the model gives its slot back;
   *   3b. story 14.6: with a money cap set, the most the attempt can cost the account is reserved from the app's and the
   *      workspace's daily spend (429 SPEND_CAP_REACHED; a storage error is 503 SPEND_CAP_UNAVAILABLE), and settled at
   *      the reported usage afterwards (see spend.ts). A model with no price is refused first (503 MODEL_PRICE_UNKNOWN);
   *   4. RESERVE: the call's maximum (maxPromptTokens + maxTokens at the model's rates) is debited atomically under
   *      `ai:<logId>` before anything is generated; a refusal answers 402 INSUFFICIENT_CREDITS. The debit is the balance
   *      check, so parallel calls cannot all pass on one balance. A debit that throws is retried once with the same
   *      key; a refusal after a throw is checked against the ledger (the throw may have committed). If it is still
   *      unknown, the reservation is released (a refund that only pays back what the debit actually took), a
   *      billing_failed row is written, and the call answers 500 without generating;
   *   5. a `reserved` log row is written, so a call cancelled from here on leaves a record of the held credits;
   *   6. generate. If every provider fails, the reservation is refunded (row `refunded`) and the call answers 502 (504
   *      PROVIDER_TIMEOUT when the last provider timed out);
   *   7. SETTLE: the actual cost (prompt tokens capped at the estimate, completion tokens at maxTokens, so never above the
   *      reservation) is kept and the rest refunded under `ai:<logId>:refund`; the row is updated. A provider that
   *      reports no token usage is billed the whole reservation.
   * A refund that throws is retried once with the same key, and if it throws again the ledger decides whether it
   * happened. A failed refund does not withhold the text (row refund_failed); neither does a failed log write.
   */
  async complete(
    workspaceId: string,
    userId: string,
    options: {
      prompt?: string;
      templateId?: string;
      variables?: Record<string, string>;
      model?: string;
      temperature?: number;
      maxTokens?: number;
      /** Story 3.5: the client's Idempotency-Key; a repeat in the same workspace gets 409 and never reaches the model. */
      idempotencyKey?: string;
    },
  ): Promise<CompleteOutcome> {
    let finalPrompt = options.prompt || "";
    let model = options.model || this.defaultModel;
    let temperature = options.temperature ?? 0.7;
    const tooLong = { ok: false as const, error: `The prompt is longer than ${MAX_PROMPT_CHARS} characters`, code: 400, errorCode: "PROMPT_TOO_LONG" as const };

    // Hydrate template if requested
    if (options.templateId) {
      const tmpl = await this.getTemplate(workspaceId, options.templateId);
      if (!tmpl) return { ok: false, error: "Prompt template not found", code: 404 };
      const hydrated = hydrateBounded(tmpl.template_text, options.variables ?? {}, MAX_PROMPT_CHARS);
      if (hydrated === null) return tooLong;
      finalPrompt = hydrated;
      model = options.model || tmpl.default_model;
      temperature = options.temperature ?? tmpl.temperature;
    }

    if (!finalPrompt.trim()) {
      return { ok: false, error: "Prompt cannot be empty", code: 400 };
    }
    if (finalPrompt.length > MAX_PROMPT_CHARS) return tooLong;

    const rate = this.rateFor(model);
    if (!rate) {
      return {
        ok: false,
        error: `Model "${model}" is not allowed (allowed: ${this.models.map((m) => m.id).join(", ")})`,
        code: 400,
        errorCode: "MODEL_NOT_ALLOWED",
      };
    }

    // Story 3.5: maxTokens is a hard ceiling. A request asking for more is clamped to it; one asking for none gets it.
    const requestedMaxTokens = options.maxTokens ?? this.maxTokensCap;
    if (typeof requestedMaxTokens !== "number" || !Number.isInteger(requestedMaxTokens) || requestedMaxTokens < 1) {
      return {
        ok: false,
        error: `maxTokens must be a whole number of 1 or more (at most ${this.maxTokensCap} is used)`,
        code: 400,
        errorCode: "INVALID_MAX_TOKENS",
      };
    }
    const maxTokens = Math.min(requestedMaxTokens, this.maxTokensCap);

    const idempotencyKey = options.idempotencyKey;
    if (idempotencyKey !== undefined && (typeof idempotencyKey !== "string" || !IDEMPOTENCY_KEY.test(idempotencyKey))) {
      return {
        ok: false,
        error: `Idempotency-Key must be 1 to ${MAX_IDEMPOTENCY_KEY_LENGTH} characters of letters, digits, "_", ".", ":" or "-"`,
        code: 400,
        errorCode: "INVALID_IDEMPOTENCY_KEY",
      };
    }

    const providerChain = [...(this.defaultProvider ? [this.defaultProvider] : []), ...this.fallbackProviders];
    if (!providerChain.some((name) => this.adapterFor(name))) {
      const asked = providerChain.length > 0 ? providerChain.map((n) => `"${n}"`).join(", ") : "none";
      return {
        ok: false,
        error: `NOT_CONFIGURED: no LLM provider adapter is configured (requested: ${asked}). Connect a provider before generating.`,
        code: 503,
        errorCode: "NOT_CONFIGURED",
      };
    }

    // Story 14.6: without a price the call's cost cannot be held to a money cap, so it is refused (fail closed).
    if (this.spend.refusesModel(model)) {
      console.error(`llm-gateway: model "${model}" has no entry in the modelPrices setting, and a daily spend cap is set, so its calls are refused`);
      return {
        ok: false,
        error: `Model "${model}" has no price, so it cannot be used while a daily spend limit is set`,
        code: 503,
        errorCode: "MODEL_PRICE_UNKNOWN",
      };
    }

    const charger = this.billing === "wallet" ? this.charger : undefined;
    if (this.billing === "wallet" && !charger) {
      return {
        ok: false,
        error: 'BILLING_NOT_CONFIGURED: billing is "wallet" but no wallet is wired; add credit-wallet or set the billingMode setting to "none"',
        code: 503,
        errorCode: "BILLING_NOT_CONFIGURED",
      };
    }

    const logId = `ail_${crypto.randomUUID().replace(/-/g, "")}`;
    const promptCap = maxPromptTokens(finalPrompt);
    const reserved = costInCredits(rate, promptCap, maxTokens);

    // Story 3.5: a client's Idempotency-Key is claimed once per workspace before anything is counted, charged or
    // generated. A repeated key never reaches the model or the wallet. A call that ends without text releases its key.
    if (idempotencyKey !== undefined) {
      const claim = await this.claimRequestKey(workspaceId, idempotencyKey, logId, userId);
      if (claim.kind === "taken") {
        return {
          ok: false,
          error: "This Idempotency-Key was already used in this workspace; nothing was generated or charged",
          code: 409,
          errorCode: "IDEMPOTENCY_KEY_REUSED",
          ...(claim.logId ? { logId: claim.logId } : {}),
        };
      }
      if (claim.kind === "error") {
        const correlationId = newCorrelationId();
        console.error(`llm-gateway: claiming an idempotency key failed [${correlationId}]`);
        return { ok: false, error: "Internal error", code: 500, errorCode: "INTERNAL_ERROR", correlationId };
      }
    }
    let delivered = false;
    try {
      // Story 3.5: a cheap balance read first, so a wallet that cannot cover the call does not use up a daily slot. The
      // atomic reservation below stays the real check; a read that fails leaves the decision to it.
      if (charger) {
        let balanceMilli: number | undefined;
        try {
          balanceMilli = await charger.balanceMilli(this.db, workspaceId, reserved * MILLI_PER_CREDIT);
        } catch {
          balanceMilli = undefined;
        }
        if (typeof balanceMilli === "number" && Number.isFinite(balanceMilli) && balanceMilli < reserved * MILLI_PER_CREDIT) {
          return { ok: false, error: `Insufficient credits: this call can cost up to ${reserved} credits`, code: 402, errorCode: "INSUFFICIENT_CREDITS" };
        }
      }
      // Story 3.5: the daily caps, taken atomically before the model is called. Fail closed on any storage error.
      // Story 6.9: a workspace that has never paid also takes a slot of the shared unpaid pool.
      const caps = await this.capsFor(workspaceId);
      const slotTaken = await takeCallSlot(this.db, workspaceId, caps);
      if (!slotTaken.ok) return slotRefusal(slotTaken);
      const spend = this.spend.forCall(this.db, { workspaceId, logId, model, maxPromptTokens: promptCap, maxTokens });
      const overSpend = await spend.reserve();
      if (overSpend) {
        await giveBackCallSlot(this.db, slotTaken.slot);
        return spendRefusal(overSpend);
      }
      const outcome = await this.generateAndBill(workspaceId, userId, {
        logId,
        prompt: finalPrompt,
        model,
        rate,
        temperature,
        maxTokens,
        promptCap,
        reserved,
        providerChain,
        charger,
        slot: slotTaken.slot,
        caps,
        spend,
      });
      delivered = outcome.ok;
      if (delivered && idempotencyKey !== undefined) await this.completeRequestKey(workspaceId, idempotencyKey, logId);
      return outcome;
    } finally {
      if (idempotencyKey !== undefined && !delivered) await this.releaseRequestKey(workspaceId, idempotencyKey, logId);
    }
  }

  /**
   * Story 6.9: the caps a call from this workspace is held to. A workspace that has paid (the lookup answers true) is held
   * to the workspace and app caps only; one that has not (false) also needs a slot of the shared unpaid pool. Review M2:
   * with no lookup configured the split is off (warned once), so an app without a wallet keeps its whole cap; a
   * configured lookup that fails or answers anything but a boolean means "never paid" (fail closed). When the pool is as
   * large as the app's cap it can never refuse a call first, so the lookup is skipped.
   */
  private async capsFor(workspaceId: string): Promise<CallCaps> {
    const paidCaps = { global: this.caps.global, workspace: this.caps.workspace };
    if (this.caps.unpaid >= this.caps.global) return paidCaps;
    const unpaidCaps = { ...paidCaps, unpaid: this.caps.unpaid };
    const lookup = this.paidLookup;
    if (typeof lookup?.hasPaid !== "function") {
      warnNoPaidLookup();
      return paidCaps;
    }
    try {
      const answer: unknown = await lookup.hasPaid(this.db, workspaceId);
      if (typeof answer !== "boolean") {
        console.error("llm-gateway: the paid lookup answered something other than true or false; the workspace is held to the unpaid pool");
        return unpaidCaps;
      }
      return answer ? paidCaps : unpaidCaps;
    } catch (error: unknown) {
      console.error("llm-gateway: reading whether the workspace has paid failed; it is held to the unpaid pool", errorText(error));
      return unpaidCaps;
    }
  }

  /**
   * Steps 4 to 7 of complete(): reserve, generate, settle. The call's first daily slot is given back if it ends before
   * the model is called (a refused or failed reservation); once the model has been called, the slot stays taken.
   *
   * Story 3.5: every provider attempt uses its own daily slot (a fallback takes a new one, and is not tried when none
   * is left), and nothing falls back after a timeout. An attempt that timed out or came back empty may still have been
   * paid for by the account, so then the call keeps its whole reservation instead of refunding it.
   */
  private async generateAndBill(
    workspaceId: string,
    userId: string,
    call: {
      logId: string;
      prompt: string;
      model: string;
      rate: ModelRate;
      temperature: number;
      maxTokens: number;
      promptCap: number;
      reserved: number;
      providerChain: string[];
      charger: CreditCharger | undefined;
      slot: CallSlot;
      caps: CallCaps;
      spend: CallSpend;
    },
  ): Promise<CompleteOutcome> {
    const { logId, prompt: finalPrompt, model, rate, temperature, maxTokens, promptCap, reserved, providerChain, charger, spend } = call;
    let reachedModel = false;
    try {
      const money: Money | undefined = charger ? { charger, workspaceId, userId, reserveKey: `ai:${logId}`, refundKey: `ai:${logId}:refund` } : undefined;
      const baseRow = {
        id: logId,
        user_id: userId,
        provider: providerChain[0]!.slice(0, 64),
        model: model.slice(0, 64),
        prompt_tokens: 0,
        completion_tokens: 0,
        latency_ms: 0,
      };

      // 4. Reserve the most the call can cost. The atomic debit is the balance check: credit before the call.
      let rowWritten = false;
      if (money) {
        const reservation = await this.reserve(money, reserved);
        if (reservation === "refused") {
          return { ok: false, error: `Insufficient credits: this call can cost up to ${reserved} credits`, code: 402, errorCode: "INSUFFICIENT_CREDITS" };
        }
        if (reservation === "unknown") {
          const correlationId = newCorrelationId();
          // Release whatever was taken: the refund pays back only what the debit under the reservation key took.
          const released = await this.release(money, reserved, correlationId);
          const held = released === "failed" ? reserved : 0;
          console.error(
            `llm-gateway: reserving credits failed [${correlationId}] log ${logId} workspace ${workspaceId} reserved ${reserved}; ` +
              (held > 0 ? `${held} may still be held` : "nothing is held"),
          );
          await this.insertLog(correlationId, workspaceId, { ...baseRow, cost_credits: held, billing_status: "billing_failed" });
          return { ok: false, error: "The generation could not be billed", code: 500, errorCode: "INTERNAL_ERROR", correlationId };
        }
        // 5. A record of the held credits exists before generation, so a cancelled call can be reconciled.
        rowWritten = await this.insertLog(newCorrelationId(), workspaceId, {
          ...baseRow,
          ...spend.logCost,
          cost_credits: reserved,
          billing_status: "reserved",
        });
      }

      let lastError: unknown = null;
      let successfulProvider: LlmProviderAdapter | null = null;
      let completionOutput: ProviderOutput | null = null;
      let attempts = 0;
      let accountMayHavePaid = false;
      let stoppedByCap = false;
      const startTime = Date.now();

      // 6. Generate. From here on the call's daily slots stay taken: the account may pay for an attempt even if it fails.
      for (const provName of providerChain) {
        const adapter = this.adapterFor(provName);
        if (!adapter) continue;
        if (attempts > 0) {
          const extra = await takeCallSlot(this.db, workspaceId, call.caps);
          if (!extra.ok) {
            stoppedByCap = true;
            break;
          }
          // Story 14.6: the failed attempt keeps its reservation; this one needs room for its own.
          const overSpend = await spend.reserve();
          if (overSpend) {
            if (overSpend.reason === "error") console.error("llm-gateway: the daily spend could not be reserved for a fallback", errorText(overSpend.error));
            await giveBackCallSlot(this.db, extra.slot);
            stoppedByCap = true;
            break;
          }
        }
        attempts += 1;
        reachedModel = true;
        try {
          completionOutput = await adapter.generate(finalPrompt, model, { temperature, maxTokens });
          successfulProvider = adapter;
          break; // Successfully generated!
        } catch (err: unknown) {
          lastError = err;
          if (err instanceof ProviderTimeoutError || err instanceof ProviderEmptyAnswerError) accountMayHavePaid = true;
          // A timed-out call may still be running (and billed): never start another one after it.
          if (err instanceof ProviderTimeoutError) break;
        }
      }

      if (!successfulProvider || !completionOutput) {
        const correlationId = newCorrelationId();
        await spend.keep();
        // The provider's message can carry request details or a key; it goes to the log only, never to the caller.
        console.error(
          `llm-gateway: all providers failed [${correlationId}]${stoppedByCap ? " (no daily call or spend left for a fallback)" : ""}`,
          errorText(lastError),
        );
        let chargedCredits = 0;
        if (money) {
          if (accountMayHavePaid) {
            // The account may have paid Workers AI for this attempt: the caller pays the reservation, nothing is refunded.
            chargedCredits = reserved;
            await this.finishLog(correlationId, workspaceId, rowWritten, {
              ...baseRow,
              ...spend.logCost,
              latency_ms: Date.now() - startTime,
              cost_credits: reserved,
              billing_status: "charged",
            });
          } else {
            const released = (await this.release(money, reserved, correlationId)) === "refunded";
            await this.finishLog(correlationId, workspaceId, rowWritten, {
              ...baseRow,
              ...spend.logCost,
              latency_ms: Date.now() - startTime,
              cost_credits: released ? 0 : reserved,
              billing_status: released ? "refunded" : "billing_failed",
            });
          }
        }
        const charged = chargedCredits > 0 ? { chargedCredits } : {};
        if (lastError instanceof ProviderTimeoutError) {
          return { ok: false, error: PROVIDER_TIMEOUT_MESSAGE, code: 504, errorCode: "PROVIDER_TIMEOUT", correlationId, ...charged };
        }
        return { ok: false, error: PROVIDER_ERROR_MESSAGE, code: 502, errorCode: "PROVIDER_ERROR", correlationId, ...charged };
      }

      const latencyMs = Date.now() - startTime;
      await spend.settle(completionOutput.promptTokens, completionOutput.completionTokens);
      // Story 3.5: the provider's reported usage sets the cost. Without it, or when an earlier attempt may have been paid
      // for by the account, the call is billed at its reservation.
      const usageReported = isTokenCount(completionOutput.promptTokens) && isTokenCount(completionOutput.completionTokens);
      const promptTokens = usageReported ? wholeTokens(completionOutput.promptTokens!) : promptCap;
      const completionTokens = usageReported ? wholeTokens(completionOutput.completionTokens!) : maxTokens;
      // 7. Priced at the allowlisted model the caller asked for, whatever name the provider reports back, and never above
      // the reservation: the billed tokens are capped at the estimate and at maxTokens.
      const costCredits =
        usageReported && !accountMayHavePaid ? costInCredits(rate, Math.min(promptTokens, promptCap), Math.min(completionTokens, maxTokens)) : reserved;

      let billingStatus: BillingStatus = "not_billed";
      let costTaken = costCredits;
      const correlationId = newCorrelationId();
      if (money) {
        billingStatus = "charged";
        if (reserved > costCredits && (await this.release(money, reserved - costCredits, correlationId)) !== "refunded") {
          billingStatus = "refund_failed";
          costTaken = reserved;
        }
      }

      // A failed log write is logged but does not withhold the text the caller has paid for.
      await this.finishLog(correlationId, workspaceId, rowWritten, {
        ...baseRow,
        ...spend.logCost,
        provider: successfulProvider.name.slice(0, 64),
        model: String(completionOutput.modelUsed).slice(0, 64),
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        cost_credits: costTaken,
        latency_ms: latencyMs,
        billing_status: billingStatus,
      });

      const result: LlmResult = {
        text: completionOutput.text,
        provider: successfulProvider.name,
        model: completionOutput.modelUsed,
        promptTokens,
        completionTokens,
        costCredits: costTaken,
        latencyMs,
        billed: billingStatus !== "not_billed",
      };

      return { ok: true, result };
    } finally {
      if (!reachedModel) {
        await giveBackCallSlot(this.db, call.slot);
        await spend.release();
      }
    }
  }

  /**
   * Claims a client's Idempotency-Key for this workspace. Expired claims are deleted first: a finished one after 24
   * hours, and a pending one (left by a call that crashed) after 10 minutes. "taken" carries the claim's log id.
   */
  private async claimRequestKey(
    workspaceId: string,
    key: string,
    logId: string,
    userId: string,
  ): Promise<{ kind: "claimed" } | { kind: "taken"; logId: string | null } | { kind: "error" }> {
    try {
      await this.db
        .prepare(
          "DELETE FROM ai_request_keys WHERE workspace_id = ? AND ((status = 'done' AND created_at < datetime('now', '-24 hours')) OR (status = 'pending' AND created_at < datetime('now', '-10 minutes')))",
        )
        .bind(workspaceId)
        .run();
      const res = await this.db
        .prepare(
          "INSERT INTO ai_request_keys (workspace_id, request_key, log_id, user_id, status) VALUES (?, ?, ?, ?, 'pending') ON CONFLICT (workspace_id, request_key) DO NOTHING",
        )
        .bind(workspaceId, key, logId, userId)
        .run();
      if (Number(res.meta?.changes ?? 0) === 1) return { kind: "claimed" };
      const row = await this.db
        .prepare("SELECT log_id FROM ai_request_keys WHERE workspace_id = ? AND request_key = ?")
        .bind(workspaceId, key)
        .first<{ log_id: string }>();
      return { kind: "taken", logId: row?.log_id ?? null };
    } catch (err: unknown) {
      console.error("llm-gateway: the idempotency key table could not be written", errorText(err));
      return { kind: "error" };
    }
  }

  /** Marks a claimed key as used by a call that delivered text (kept for 24 hours). Never throws. */
  private async completeRequestKey(workspaceId: string, key: string, logId: string): Promise<void> {
    try {
      await this.db
        .prepare("UPDATE ai_request_keys SET status = 'done' WHERE workspace_id = ? AND request_key = ? AND log_id = ?")
        .bind(workspaceId, key, logId)
        .run();
    } catch (err: unknown) {
      // The claim stays pending and expires after 10 minutes.
      console.error("llm-gateway: marking an idempotency key used failed", errorText(err));
    }
  }

  /** Releases this call's own claim after it delivered no text, so the client can retry. Never throws. */
  private async releaseRequestKey(workspaceId: string, key: string, logId: string): Promise<void> {
    try {
      await this.db.prepare("DELETE FROM ai_request_keys WHERE workspace_id = ? AND request_key = ? AND log_id = ?").bind(workspaceId, key, logId).run();
    } catch (err: unknown) {
      console.error("llm-gateway: releasing an idempotency key failed", errorText(err));
    }
  }

  /**
   * Debits the reservation: "taken", "refused" (the wallet cannot cover it), or "unknown" (it may or may not have
   * committed). A throw is retried once with the same key; a refusal that follows a throw is checked on the ledger,
   * because the wallet checks the balance before the key and the thrown attempt may have committed.
   */
  private async reserve(money: Money, credits: number): Promise<"taken" | "refused" | "unknown"> {
    const errors: unknown[] = [];
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let outcome: ChargeOutcome;
      try {
        outcome = await money.charger.debit(this.db, money.workspaceId, credits * MILLI_PER_CREDIT, money.reserveKey, "AI generation (reserved)", money.userId);
      } catch (err: unknown) {
        errors.push(err);
        continue;
      }
      if (outcome.ok) return "taken";
      if (errors.length === 0) return "refused";
      try {
        return (await money.charger.settled(this.db, money.workspaceId, money.reserveKey)) ? "taken" : "refused";
      } catch (err: unknown) {
        errors.push(err);
        return "unknown";
      }
    }
    console.error(`llm-gateway: reservation ${money.reserveKey} threw twice`, ...errors.map(errorText));
    return "unknown";
  }

  /**
   * Gives back up to `credits` of the reservation under the refund key: "refunded", "nothing" (no reservation was
   * recorded, so nothing is held) or "failed". A throw is retried once with the same key; after a second throw the
   * ledger says whether the refund happened.
   */
  private async release(money: Money, credits: number, correlationId: string): Promise<"refunded" | "nothing" | "failed"> {
    const errors: unknown[] = [];
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const refunded = await money.charger.refund(
          this.db,
          money.workspaceId,
          credits * MILLI_PER_CREDIT,
          money.refundKey,
          money.reserveKey,
          "AI generation (unused reservation)",
          money.userId,
        );
        if (refunded.ok) return "refunded";
        if (refunded.code === "NOTHING_TO_REFUND") return "nothing";
        console.error(`llm-gateway: refunding ${credits} credits under ${money.refundKey} was refused [${correlationId}]`, refunded.code);
        return "failed";
      } catch (err: unknown) {
        errors.push(err);
      }
    }
    try {
      if (await money.charger.settled(this.db, money.workspaceId, money.refundKey)) return "refunded";
    } catch (err: unknown) {
      errors.push(err);
    }
    console.error(`llm-gateway: refunding ${credits} credits under ${money.refundKey} failed [${correlationId}]`, ...errors.map(errorText));
    return "failed";
  }

  /** Inserts a generation log row. True if written; a failure is logged with the correlation id and never thrown. */
  private async insertLog(correlationId: string, workspaceId: string, row: Omit<GenerationLogRecord, "workspace_id" | "created_at">): Promise<boolean> {
    try {
      await scoped(this.db, workspaceId).insert("ai_generation_logs", { ...row, created_at: new Date().toISOString() });
      return true;
    } catch (err: unknown) {
      console.error(`llm-gateway: writing generation log ${row.id} failed [${correlationId}]`, errorText(err));
      return false;
    }
  }

  /** Updates the reserved row (or inserts the row when it was never written). Failures are logged, never thrown. */
  private async finishLog(
    correlationId: string,
    workspaceId: string,
    rowWritten: boolean,
    row: Omit<GenerationLogRecord, "workspace_id" | "created_at">,
  ): Promise<void> {
    if (!rowWritten) {
      await this.insertLog(correlationId, workspaceId, row);
      return;
    }
    try {
      const { id, ...rest } = row;
      await scoped(this.db, workspaceId).update("ai_generation_logs", rest, "id = ?", [id]);
    } catch (err: unknown) {
      console.error(`llm-gateway: updating generation log ${row.id} to ${row.billing_status} failed [${correlationId}]`, errorText(err));
    }
  }

  /**
   * Computes aggregated usage telemetry for a workspace. Story 1.13: only generations that were delivered count
   * (charged, refund_failed and not_billed rows); reserved, refunded and billing_failed rows are left out of the totals
   * and the count.
   */
  async getUsageStats(workspaceId: string): Promise<{
    totalPromptTokens: number;
    totalCompletionTokens: number;
    totalCostCredits: number;
    requestCount: number;
  }> {
    interface StatsRow {
      total_prompt: number | null;
      total_comp: number | null;
      total_cost: number | null;
      req_count: number;
    }

    const row = await scoped(this.db, workspaceId)
      .raw(
        `
      SELECT SUM(prompt_tokens) as total_prompt,
             SUM(completion_tokens) as total_comp,
             SUM(cost_credits) as total_cost,
             COUNT(*) as req_count
      FROM ai_generation_logs
      WHERE workspace_id = ? AND billing_status IN ('charged', 'refund_failed', 'not_billed')
    `,
        [workspaceId],
      )
      .first<StatsRow>();

    return {
      totalPromptTokens: row?.total_prompt ?? 0,
      totalCompletionTokens: row?.total_comp ?? 0,
      totalCostCredits: row?.total_cost ?? 0,
      requestCount: row?.req_count ?? 0,
    };
  }
}

/** The money side of one call: the charger, whose wallet, and the call's two idempotency keys. */
interface Money {
  charger: CreditCharger;
  workspaceId: string;
  userId: string;
  reserveKey: string;
  refundKey: string;
}

let warnedNoPaidLookup = false;

/** Story 6.9: said once per isolate, so the log is not filled with it. */
function warnNoPaidLookup(): void {
  if (warnedNoPaidLookup) return;
  warnedNoPaidLookup = true;
  console.warn(
    "llm-gateway: no wallet with hasPaid (credit-wallet 2.1.0 or later) is wired, so the unpaid share of the daily AI cap is off: every workspace uses the app's whole cap",
  );
}

const CAP_REACHED_MESSAGES = {
  global: "The app's daily limit on AI calls is reached; try again after 00:00 UTC",
  workspace: "This workspace's daily limit on AI calls is reached; try again after 00:00 UTC",
  unpaid: "The daily limit on AI calls for workspaces that have not paid is reached; try again after 00:00 UTC",
} as const;
/** The `scope` of each limit in an answer: the app's is called `app`, as for the money caps. */
const CAP_SCOPES = { global: "app", workspace: "workspace", unpaid: "unpaid" } as const;

/** Story 3.5: the answer for a call that could not take a daily slot (a cap reached, or the counter unavailable). */
function slotRefusal(outcome: Exclude<SlotOutcome, { ok: true }>): CompleteOutcome {
  if (outcome.reason === "cap_reached") {
    return {
      ok: false,
      error: CAP_REACHED_MESSAGES[outcome.scope],
      code: 429,
      errorCode: "DAILY_CAP_REACHED",
      scope: CAP_SCOPES[outcome.scope],
      resetAt: spendResetAt(outcome.day),
    };
  }
  const correlationId = newCorrelationId();
  console.error(`llm-gateway: the daily call counter could not be read or updated [${correlationId}]`, errorText(outcome.error));
  return {
    ok: false,
    error: "The daily limit on AI calls could not be checked, so the call was refused",
    code: 503,
    errorCode: "DAILY_CAP_UNAVAILABLE",
    correlationId,
  };
}

const SPEND_CAP_MESSAGES = {
  app: "The app's daily spending limit on AI cannot cover this call; try again after 00:00 UTC",
  workspace: "This workspace's daily spending limit on AI cannot cover this call; try again after 00:00 UTC",
  plan: "The daily spending limit on AI of this workspace's plan cannot cover this call; try again after 00:00 UTC",
} as const;

/** Story 14.6: the answer for a call with no room under a money cap, or whose spend could not be reserved. */
function spendRefusal(refusal: SpendRefusal): CompleteOutcome {
  if (refusal.reason === "cap_reached") {
    return {
      ok: false,
      error: SPEND_CAP_MESSAGES[refusal.scope],
      code: 429,
      errorCode: "SPEND_CAP_REACHED",
      scope: refusal.scope,
      resetAt: refusal.resetAt,
    };
  }
  const correlationId = newCorrelationId();
  console.error(`llm-gateway: the daily spend could not be reserved [${correlationId}]`, errorText(refusal.error));
  return {
    ok: false,
    error: "The daily spending limit on AI could not be checked, so the call was refused",
    code: 503,
    errorCode: "SPEND_CAP_UNAVAILABLE",
    correlationId,
  };
}

/** A short id that ties a client's error answer to the server log line that has the details. */
export function newCorrelationId(): string {
  return `err_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

/** Story 3.5: true for a token count a provider actually reported (a finite number). */
function isTokenCount(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n);
}

/** A provider's token count as a whole number of zero or more (a misbehaving adapter cannot make the cost negative). */
function wholeTokens(n: number): number {
  return Number.isFinite(n) && n > 0 ? Math.ceil(n) : 0;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
