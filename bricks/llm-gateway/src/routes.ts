import { Hono } from "hono";
import { z } from "zod";
import type { D1Like, RequestContext } from "@tangebricks/sdk";
import { WORKSPACE_ADMIN_ROLES, pxEnvironment, workspaceRoleRefusal } from "@tangebricks/sdk";
import {
  DEFAULT_MAX_TOKENS_CAP,
  DEFAULT_MODELS,
  LlmGatewayService,
  MAX_PROMPT_CHARS,
  checkMaxTokensCap,
  newCorrelationId,
  parseFallbackProviders,
  parseModelRates,
} from "./gateway.ts";
import type { BillingMode, CreditCharger, LlmProviderAdapter, ModelRate, PaidStatusLookup } from "./gateway.ts";
import { DEFAULT_DAILY_CALL_CAP, DEFAULT_WORKSPACE_DAILY_CALL_CAP, checkCap, checkUnpaidCap } from "./caps.ts";
import { SpendLimits } from "./spend.ts";
import type { SpendOptions } from "./spend.ts";
import { WORKERS_AI_PROVIDER, WorkersAiAdapter, isAiBinding } from "./workers-ai.ts";
import type { AiBindingLike } from "./workers-ai.ts";

export interface AiEnv {
  /**
   * Story 3.5: `AI` is the Worker's Workers AI binding. When it is present (the assembler emits it for every app with
   * llm-gateway), the Workers AI adapter is registered as provider "workers-ai"; without it, generation answers 503
   * NOT_CONFIGURED as before.
   */
  Bindings: { DB: D1Like; AI?: AiBindingLike };
  Variables: {
    user?: { uid: string; email?: string };
    workspace?: { id: string; role?: string; suspended?: boolean };
    /** The verified request context set by the workspace middleware; the only source of the caller's role. */
    ctx?: RequestContext;
  };
}

/** Story 14.6: the money options (modelPrices, the daily spend caps, planLookup and so on) are SpendOptions, in spend.ts. */
export interface AiRouteOptions extends SpendOptions {
  provider?: string;
  /** Story 1.13 / 3.5: the hard maxTokens ceiling (default 256): more is clamped to it; a request with none gets it. */
  maxTokens?: number;
  /** Story 3.5: model calls per UTC day for the whole app (default 200; 0 turns generation off). */
  dailyCallCap?: number;
  /** Story 3.5: model calls per UTC day for one workspace (default 50; 0 turns generation off). */
  workspaceDailyCallCap?: number;
  /**
   * Story 6.9: model calls per UTC day shared by every workspace that has never paid. Absent or -1 (the setting's
   * default): 20% of dailyCallCap, rounded down, at least 1, and 0 when dailyCallCap is 0. Otherwise 0 to 5000 (or the
   * routes are not created); a value above dailyCallCap is clamped to it, with a warning.
   */
  unpaidDailyCallCap?: number;
  /**
   * Story 6.9: where the gateway asks whether a workspace has paid (`hasPaid`). Without it the charger is asked (in an
   * assembled app, credit-wallet's walletCharger, wired with billing "wallet"); with neither, or a wallet older than
   * credit-wallet 2.1.0, the unpaid split is off. A host that mounts the routes with billing "none" can pass
   * credit-wallet's walletCharger here to keep the split.
   */
  paidLookup?: PaidStatusLookup;
  adapters?: LlmProviderAdapter[];
  /** Story 1.13: "wallet" (default) charges every generation through `charger`; "none" never charges. */
  billing?: BillingMode;
  /** Story 1.13: the wallet charger; the assembler wires credit-wallet's walletCharger here (`$capability`). */
  charger?: CreditCharger;
  /** Story 1.13: the model allowlist with prices, "id:promptCreditsPer1k:completionCreditsPer1k,..." or a list. */
  models?: string | readonly ModelRate[];
  /**
   * Story 1.13: providers tried after `provider` fails, comma-separated or a list (deduplicated, at most 3). Only the
   * app configures these; a request cannot name a provider.
   */
  fallbackProviders?: string | readonly string[];
}

/** Template variables: at most 64 of them, names up to 64 characters, values up to 16384 characters. */
const VariablesSchema = z
  .record(z.string().max(64), z.string().max(16384))
  .refine((v) => Object.keys(v).length <= 64, { message: "at most 64 template variables" });

const CreateTemplateSchema = z.object({
  name: z.string().min(1).max(100),
  templateText: z.string().min(1).max(MAX_PROMPT_CHARS),
  // Without one, the template gets the app's default model (the first on the allowlist).
  defaultModel: z.string().max(64).optional(),
  temperature: z.number().min(0).max(2).default(0.7),
});

export function createAiRoutes(options: AiRouteOptions = {}): Hono<AiEnv> {
  const app = new Hono<AiEnv>();
  // Checked once, when the app starts: a bad billing mode, model list or token cap stops it rather than letting an
  // unpriced or unbilled call through.
  const billing = options.billing ?? "wallet";
  if (billing !== "wallet" && billing !== "none") throw new Error(`llm-gateway: billing must be "wallet" or "none"`);
  const models = parseModelRates(options.models ?? DEFAULT_MODELS);
  const maxTokensCap = checkMaxTokensCap(options.maxTokens ?? DEFAULT_MAX_TOKENS_CAP);
  const fallbackProviders = parseFallbackProviders(options.fallbackProviders, options.provider);
  const dailyCallCap = checkCap(options.dailyCallCap ?? DEFAULT_DAILY_CALL_CAP, "dailyCallCap");
  const workspaceDailyCallCap = checkCap(options.workspaceDailyCallCap ?? DEFAULT_WORKSPACE_DAILY_CALL_CAP, "workspaceDailyCallCap");
  const unpaidDailyCallCap = checkUnpaidCap(options.unpaidDailyCallCap, dailyCallCap);
  // Story 14.6: a malformed price table or money cap stops the app here too, rather than leaving calls uncapped.
  const spend: SpendOptions = {
    ...(options.modelPrices !== undefined ? { modelPrices: options.modelPrices } : {}),
    ...(options.dailySpendCapMicro !== undefined ? { dailySpendCapMicro: options.dailySpendCapMicro } : {}),
    ...(options.workspaceDailySpendCapMicro !== undefined ? { workspaceDailySpendCapMicro: options.workspaceDailySpendCapMicro } : {}),
    ...(options.planDailySpendCaps !== undefined ? { planDailySpendCaps: options.planDailySpendCaps } : {}),
    ...(options.planLookup ? { planLookup: options.planLookup } : {}),
    ...(options.defaultPlan !== undefined ? { defaultPlan: options.defaultPlan } : {}),
    ...(options.auditRecorder ? { auditRecorder: options.auditRecorder } : {}),
  };
  new SpendLimits(spend);
  // Story 3.5 (R11): any app whose Worker has the AI binding gets the Workers AI adapter; an adapter passed in under the
  // same name wins. Every call it makes still goes through the gateway's allowlist, ceiling, caps and wallet.
  const adaptersFor = (env: AiEnv["Bindings"] | undefined): LlmProviderAdapter[] => {
    const given = options.adapters ?? [];
    const ai = env?.AI;
    if (!isAiBinding(ai) || given.some((a) => a.name === WORKERS_AI_PROVIDER)) return given;
    return [...given, new WorkersAiAdapter(ai)];
  };
  const serviceFor = (env: AiEnv["Bindings"]) =>
    new LlmGatewayService(env.DB, adaptersFor(env), options.provider, {
      environment: pxEnvironment(env),
      billing,
      ...(options.charger ? { charger: options.charger } : {}),
      ...(options.paidLookup ? { paidLookup: options.paidLookup } : {}),
      models,
      maxTokensCap,
      dailyCallCap,
      workspaceDailyCallCap,
      unpaidDailyCallCap,
      fallbackProviders,
      spend,
    });

  const GenerateSchema = z.object({
    prompt: z.string().max(MAX_PROMPT_CHARS).optional(),
    templateId: z.string().max(64).optional(),
    variables: VariablesSchema.optional(),
    model: z.string().max(64).optional(),
    temperature: z.number().min(0).max(2).optional(),
    // Story 3.5: more than the ceiling is clamped to it by the service, never sent to the model.
    maxTokens: z.number().int().min(1).optional(),
    // Story 1.13: no provider or fallbackProviders here. Unknown keys are dropped, so a body naming a provider is ignored.
  });

  // Generate text
  app.post("/ai/generate", async (c) => {
    const user = c.get("user");
    const workspace = c.get("workspace");
    if (!workspace) return c.json({ error: "Missing workspace context" }, 400);
    const userId = user?.uid || "system";

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const parsed = GenerateSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues.map((i) => i.message).join(", ") }, 400);
    }
    const idempotencyKey = c.req.header("idempotency-key");

    let result: Awaited<ReturnType<LlmGatewayService["complete"]>>;
    try {
      result = await serviceFor(c.env).complete(workspace.id, userId, { ...parsed.data, ...(idempotencyKey !== undefined ? { idempotencyKey } : {}) });
    } catch (err: unknown) {
      // No raw error reaches the caller; the details are logged with the correlation id it is given.
      const correlationId = newCorrelationId();
      console.error(`llm-gateway: POST /ai/generate failed [${correlationId}]`, err instanceof Error ? err.message : String(err));
      return c.json({ error: "Internal error", code: "INTERNAL_ERROR", correlationId }, 500);
    }

    if (!result.ok) {
      return c.json(
        {
          error: result.error,
          ...(result.errorCode ? { code: result.errorCode } : {}),
          ...(result.correlationId ? { correlationId: result.correlationId } : {}),
          ...(result.logId ? { logId: result.logId } : {}),
          ...(result.chargedCredits ? { chargedCredits: result.chargedCredits } : {}),
          ...(result.scope ? { scope: result.scope } : {}),
          ...(result.resetAt ? { resetAt: result.resetAt } : {}),
        },
        result.code as 400 | 402 | 404 | 409 | 429 | 500 | 502 | 503 | 504,
      );
    }

    return c.json({ result: result.result }, 200);
  });

  // List templates
  app.get("/ai/templates", async (c) => {
    const workspace = c.get("workspace");
    if (!workspace) return c.json({ error: "Missing workspace context" }, 400);

    const service = serviceFor(c.env);
    const templates = await service.listTemplates(workspace.id);
    return c.json({ templates }, 200);
  });

  // Create template. Templates are shared by every member's generations, so creating one needs owner or admin (sweep A6).
  app.post("/ai/templates", async (c) => {
    const denied = workspaceRoleRefusal(c.get("user"), c.get("ctx"), WORKSPACE_ADMIN_ROLES);
    if (denied) return c.json(denied.body, denied.status);
    const workspace = c.get("workspace");
    if (!workspace) return c.json({ error: "Missing workspace context" }, 400);

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const parsed = CreateTemplateSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues.map((i) => i.message).join(", ") }, 400);
    }

    const service = serviceFor(c.env);
    const result = await service.createTemplate(workspace.id, parsed.data.name, parsed.data.templateText, parsed.data.defaultModel, parsed.data.temperature);

    if (!result.ok) {
      return c.json({ error: result.error, ...(result.errorCode ? { code: result.errorCode } : {}) }, result.code as 400 | 500);
    }

    return c.json({ template: result.template }, 201);
  });

  // Get usage telemetry
  app.get("/ai/usage", async (c) => {
    const workspace = c.get("workspace");
    if (!workspace) return c.json({ error: "Missing workspace context" }, 400);

    const service = serviceFor(c.env);
    const usage = await service.getUsageStats(workspace.id);
    return c.json({ usage }, 200);
  });

  return app;
}
