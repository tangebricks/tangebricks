import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { requirePermission } from "@tangebricks/sdk";
import { MarketplaceSplitsService } from "./splits.ts";
import { splitsMiddleware, type SplitsEnv } from "./middleware.ts";
import { MARKETPLACE_PERMISSIONS } from "./permissions.ts";

const VendorIdSchema = z.string().trim().min(1).max(128);
const CurrencySchema = z.string().regex(/^[A-Za-z]{3}$/, "currency must be three letters");
const IdempotencyKeySchema = z.string().min(1).max(128);

const SetContractSchema = z.object({
  vendorId: VendorIdSchema,
  platformFeePercent: z.number().min(0).max(100).optional(),
  escrowDays: z.number().int().min(0).max(365).optional(),
  payoutMethod: z.enum(["stripe_connect", "wise", "manual"]).optional(),
  payoutDestination: z.string().max(255).optional(),
});

const ProcessSplitSchema = z.object({
  vendorId: VendorIdSchema,
  orderId: z.string().trim().min(1).max(128),
  grossAmountCents: z.number().int().min(0),
  currency: CurrencySchema.optional(),
  idempotencyKey: IdempotencyKeySchema.optional(),
});

const RequestPayoutSchema = z.object({
  vendorId: VendorIdSchema,
  amountCents: z.number().int().min(1),
  currency: CurrencySchema.optional(),
  idempotencyKey: IdempotencyKeySchema.optional(),
});

type Ctx = Context<SplitsEnv>;

/** Every error answer has the shared shape `{ error: { code, message } }`. */
const fail = (c: Ctx, status: ContentfulStatusCode, code: string, message: string) => c.json({ error: { code, message } }, status);
const noContext = (c: Ctx) => fail(c, 400, "MISSING_WORKSPACE_CONTEXT", "Missing workspace context");
const vendorNotFound = (c: Ctx) => fail(c, 404, "VENDOR_NOT_FOUND", "Vendor not found");
const serviceOf = (c: Ctx) => c.get("splitsService") || new MarketplaceSplitsService(c.env.DB);

/** The validated body, or the 400 to send. */
async function readBody<T>(c: Ctx, schema: z.ZodType<T>): Promise<{ data: T } | { refused: Response }> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return { refused: fail(c, 400, "INVALID_JSON", "Invalid JSON body") };
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) return { refused: fail(c, 400, "VALIDATION_ERROR", parsed.error.issues.map((i) => i.message).join(", ")) };
  return { data: parsed.data };
}

/**
 * The request's idempotency key, from the `Idempotency-Key` header or the body's `idempotencyKey`; both may be sent only
 * when they agree. Required on every route that moves money, so a retry can never move it twice.
 */
function idempotencyKeyOf(c: Ctx, bodyKey: string | undefined): { key: string } | { refused: Response } {
  const headerKey = c.req.header("Idempotency-Key");
  if (headerKey !== undefined && !IdempotencyKeySchema.safeParse(headerKey).success) {
    return { refused: fail(c, 400, "VALIDATION_ERROR", "Idempotency-Key must be 1 to 128 characters") };
  }
  if (headerKey !== undefined && bodyKey !== undefined && headerKey !== bodyKey) {
    return { refused: fail(c, 400, "VALIDATION_ERROR", "The Idempotency-Key header and the body's idempotencyKey differ") };
  }
  const key = headerKey ?? bodyKey;
  if (key === undefined) return { refused: fail(c, 400, "IDEMPOTENCY_KEY_REQUIRED", "Send an Idempotency-Key header or an idempotencyKey") };
  return { key };
}

export function createMarketplaceSplitsRoutes(): Hono<SplitsEnv> {
  const app = new Hono<SplitsEnv>();

  app.use("*", splitsMiddleware);

  // POST /marketplace/contracts
  app.post("/marketplace/contracts", async (c) => {
    const ctx = c.get("ctx");
    if (!ctx) return noContext(c);
    const denied = await requirePermission(c, MARKETPLACE_PERMISSIONS, "contracts.manage");
    if (denied) return denied;
    const body = await readBody(c, SetContractSchema);
    if ("refused" in body) return body.refused;

    const contract = await serviceOf(c).setVendorContract({ ...body.data, workspaceId: ctx.workspaceId });
    return c.json({ contract }, 201);
  });

  // GET /marketplace/contracts/:vendorId. Story 14.47: the three reads check their permission before any lookup, so a refusal
  // is the same whether the vendor exists or not.
  app.get("/marketplace/contracts/:vendorId", async (c) => {
    const ctx = c.get("ctx");
    if (!ctx) return noContext(c);
    const denied = await requirePermission(c, MARKETPLACE_PERMISSIONS, "contracts.read");
    if (denied) return denied;
    const vendorId = c.req.param("vendorId");
    const service = serviceOf(c);
    if (!(await service.vendorExists(ctx.workspaceId, vendorId))) return vendorNotFound(c);
    return c.json({ contract: await service.getVendorContract(ctx.workspaceId, vendorId) }, 200);
  });

  // POST /marketplace/splits: 201 when recorded, 200 for a retry of the same split.
  app.post("/marketplace/splits", async (c) => {
    const ctx = c.get("ctx");
    if (!ctx) return noContext(c);
    const denied = await requirePermission(c, MARKETPLACE_PERMISSIONS, "splits.record");
    if (denied) return denied;
    const body = await readBody(c, ProcessSplitSchema);
    if ("refused" in body) return body.refused;
    const idempotency = idempotencyKeyOf(c, body.data.idempotencyKey);
    if ("refused" in idempotency) return idempotency.refused;

    const result = await serviceOf(c).processSplit({ ...body.data, workspaceId: ctx.workspaceId, userId: ctx.userId, idempotencyKey: idempotency.key });
    if (!result.ok) return fail(c, 409, result.code, result.error);
    return c.json({ transaction: result.transaction }, result.duplicate ? 200 : 201);
  });

  // GET /marketplace/balances/:vendorId
  app.get("/marketplace/balances/:vendorId", async (c) => {
    const ctx = c.get("ctx");
    if (!ctx) return noContext(c);
    const denied = await requirePermission(c, MARKETPLACE_PERMISSIONS, "balances.read");
    if (denied) return denied;
    const vendorId = c.req.param("vendorId");
    const currency = CurrencySchema.safeParse(c.req.query("currency") || "usd");
    if (!currency.success) return fail(c, 400, "VALIDATION_ERROR", "currency must be three letters");
    const service = serviceOf(c);
    if (!(await service.vendorExists(ctx.workspaceId, vendorId))) return vendorNotFound(c);
    return c.json({ balance: await service.getVendorBalance(ctx.workspaceId, vendorId, currency.data) }, 200);
  });

  // POST /marketplace/payouts: 201 when paid out, 200 for a retry of the same payout.
  app.post("/marketplace/payouts", async (c) => {
    const ctx = c.get("ctx");
    if (!ctx) return noContext(c);
    const denied = await requirePermission(c, MARKETPLACE_PERMISSIONS, "payouts.request");
    if (denied) return denied;
    const body = await readBody(c, RequestPayoutSchema);
    if ("refused" in body) return body.refused;
    const idempotency = idempotencyKeyOf(c, body.data.idempotencyKey);
    if ("refused" in idempotency) return idempotency.refused;

    const result = await serviceOf(c).requestPayout({ ...body.data, workspaceId: ctx.workspaceId, userId: ctx.userId, idempotencyKey: idempotency.key });
    if (!result.ok) {
      const status = result.code === "VENDOR_NOT_FOUND" ? 404 : result.code === "IDEMPOTENCY_KEY_REUSED" ? 409 : 400;
      return fail(c, status, result.code, result.error);
    }
    return c.json({ payout: result.payout }, result.duplicate ? 200 : 201);
  });

  // GET /marketplace/payouts
  app.get("/marketplace/payouts", async (c) => {
    const ctx = c.get("ctx");
    if (!ctx) return noContext(c);
    const denied = await requirePermission(c, MARKETPLACE_PERMISSIONS, "payouts.read");
    if (denied) return denied;
    const payouts = await serviceOf(c).listPayouts(ctx.workspaceId, c.req.query("vendorId") || undefined);
    return c.json({ payouts }, 200);
  });

  return app;
}
