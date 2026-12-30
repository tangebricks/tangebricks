// Story 16.7: what every operator route shares (PX_PLATFORM_OPERATORS): who may use it, and its line in the operator log.
import type { Context } from "hono";
import type { D1Statement } from "@tangebricks/sdk";
import { refuseNonPlatformOperator, resolveStudioCaller, studioAuditLogStatements } from "./auth.ts";
import type { StudioCaller } from "./auth.ts";
import { ensureStudioD1Schema } from "./blueprint-do.ts";
import type { StudioApiEnv } from "./blueprint-do.ts";

type Ctx = Context<{ Bindings: StudioApiEnv }>;

/** The log of operator actions: rows of studio_audit_logs under this name, which is no organization's id. */
export const OPERATOR_LOG = "studio-operators";

export async function asOperator(c: Ctx, run: (caller: StudioCaller) => Promise<Response>): Promise<Response> {
  const resolved = await resolveStudioCaller(c.env, c.req.raw);
  if (!resolved.ok) return c.json({ error: resolved.error }, 401);
  const refusal = refuseNonPlatformOperator(c.env, resolved.caller);
  if (refusal) return c.json({ error: refusal }, 403);
  await ensureStudioD1Schema(c.env.STUDIO_DB);
  return run(resolved.caller);
}

/**
 * The change and its line in the log, or neither; answers how many rows the first statement changed. The log is kept for
 * good, so it never holds an email address.
 */
export async function recorded(
  c: Ctx,
  caller: StudioCaller,
  action: string,
  change: D1Statement[],
  about: { targetRef?: string; details?: Record<string, unknown> } = {},
): Promise<number> {
  const entry = { orgId: OPERATOR_LOG, actorType: "human", actorId: caller.userId, action, status: "succeeded", request: c.req.raw, ...about } as const;
  return (await c.env.STUDIO_DB.batch([...change, ...(await studioAuditLogStatements(c.env.STUDIO_DB, entry))]))[0]!.meta.changes;
}
