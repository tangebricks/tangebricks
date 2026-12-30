// Issue #218: the AD-V8 approval gate as the Studio routes use it, moved from index.ts: the refusal, the approvals the
// running requests consumed, and the middleware that gives one back when its action fails.
import { Hono } from "hono";
import { computeSemanticDiff } from "@tangebricks/blueprint";
import { createDurableObjectBlueprintClient, summarizeSemanticDiff } from "@tangebricks/mcp-server";
import { releaseApproval, requireApproval } from "./approvals.ts";
import type { BlueprintClient } from "@tangebricks/mcp-server";
import type { ApprovalBinding } from "./approvals.ts";
import type { StudioCaller } from "./auth.ts";
import type { StudioApiEnv } from "./blueprint-do.ts";
import { inboxTargetOf } from "./inbox-events.ts";
import type { InboxDoTarget } from "./inbox-events.ts";

/**
 * AD-V8: what an approval of a revert is bound to and shows: the current revision, and the semantic diff from it to the
 * target by name (bricks, entities, workflows, secret refs added, removed or changed). Both come from one read.
 */
export async function revertApprovalBinding(
  env: StudioApiEnv,
  project: string,
  targetRevision: number,
): Promise<{ blueprintRev: number; summary: Record<string, unknown> }> {
  const client = createDurableObjectBlueprintClient(env.BLUEPRINT_DO);
  const current = await client.getProject(project);
  const target = await client.getProject(project, targetRevision);
  const blueprintRev = current?.revision ?? 0;
  if (!current || !target) return { blueprintRev, summary: { targetRevision, fromRevision: blueprintRev } };
  const diff = summarizeSemanticDiff(computeSemanticDiff(current.state, target.state));
  return { blueprintRev, summary: { targetRevision, fromRevision: blueprintRev, diff } };
}

/** `client` with its revert held to the revision an approval was given for; the blueprint object checks it as it writes. */
export function holdRevertTo(client: BlueprintClient, approvedRevision: number | null): BlueprintClient {
  if (approvedRevision === null) return client;
  return { ...client, revertToRevision: (input) => client.revertToRevision({ ...input, approvedRevision } as typeof input) };
}

/**
 * An approved move to a Cloudflare account runs only the destructive migrations its approval listed (the names the request
 * confirmed). Refuses an agent's request whose plan has another one; a person's request is not held to this.
 */
export function refuseUnapprovedMigrations(
  caller: StudioCaller,
  plan: { d1: { destructiveWarnings: ReadonlyArray<{ migrationName: string }> } },
  body: { confirmDestructive?: boolean | undefined; confirmedMigrationNames?: readonly string[] | undefined } | null | undefined,
): Response | null {
  if (caller.kind !== "mcp_token") return null;
  const confirmed = new Set(body?.confirmDestructive === true ? body.confirmedMigrationNames : []);
  const requiredMigrationNames = [...new Set(plan.d1.destructiveWarnings.map((w) => w.migrationName))].filter((name) => !confirmed.has(name));
  if (requiredMigrationNames.length === 0) return null;
  return Response.json(
    {
      ok: false,
      error: {
        code: "DESTRUCTIVE_MIGRATION_CONFIRMATION_REQUIRED",
        message: `This would run destructive migrations the approval did not list: ${requiredMigrationNames.join(", ")}. Ask again with confirmDestructive: true and their names in confirmedMigrationNames.`,
        requiredMigrationNames,
      },
    },
    { status: 422 },
  );
}

/** The project's committed blueprint revision (0 when it has none), for binding an approval. */
export async function currentBlueprintRevision(env: StudioApiEnv, project: string): Promise<number> {
  const snapshot = await createDurableObjectBlueprintClient(env.BLUEPRINT_DO).getProject(project);
  return snapshot?.revision ?? 0;
}

/**
 * AD-V8: the approval gate as a route sees it. A session caller passes; an MCP token needs an approved, unused,
 * matching `approvalId`. Returns the refusal response, or null when the action may run.
 */
export async function gateDestructiveAction(
  c: { env: StudioApiEnv; req: { raw: Request } },
  caller: StudioCaller,
  binding: ApprovalBinding,
  approvalId: string | undefined,
): Promise<Response | null> {
  const inbox = inboxTargetOf(c);
  const gate = await requireApproval(c.env.STUDIO_DB, caller, binding, approvalId, { inbox });
  if (gate.ok) {
    if (gate.approvalId && gate.consumedAt) {
      approvalLeases.set(c.req.raw, {
        orgId: binding.orgId,
        projectId: binding.projectId,
        approvalId: gate.approvalId,
        consumedAt: gate.consumedAt,
        caller,
        inbox,
      });
    }
    return null;
  }
  return Response.json({ ok: false, ...gate.body }, { status: gate.status });
}

/**
 * AD-V8: approvals consumed by the request now running. The approval is consumed before the action (so it can never be
 * used twice); if the action then fails, `settleApprovalLease` gives it back so the same bound retry can run.
 */
const approvalLeases = new WeakMap<
  Request,
  { orgId: string; projectId: string; approvalId: string; consumedAt: string; caller: StudioCaller; inbox: InboxDoTarget }
>();

/** True when a gated action's answer is a failure: an error status, `ok: false`, or a failed deployment. */
async function actionFailed(res: Response): Promise<boolean> {
  if (res.status >= 400) return true;
  try {
    const body = (await res.clone().json()) as { ok?: unknown; status?: unknown; environment?: { status?: unknown } };
    return body.ok === false || body.status === "failed" || body.environment?.status === "failed";
  } catch {
    return false;
  }
}

async function settleApprovalLease(env: StudioApiEnv, request: Request, failed: boolean, reason: string): Promise<void> {
  const lease = approvalLeases.get(request);
  if (!lease) return;
  approvalLeases.delete(request);
  if (!failed) return;
  await releaseApproval(
    env.STUDIO_DB,
    lease.caller,
    {
      orgId: lease.orgId,
      projectId: lease.projectId,
      approvalId: lease.approvalId,
      consumedAt: lease.consumedAt,
      reason,
    },
    { inbox: lease.inbox },
  );
}

/** The Studio routes AD-V8 gates for an MCP token; their consumed approval is released if the action fails. */
const APPROVAL_GATED_ROUTES = [
  "/api/projects/:project/revert",
  "/api/projects/:project/import",
  "/api/projects/:project/environments/:envName/deploy",
  "/api/projects/:project/environments/:envName/promote",
  "/api/projects/:project/environments/:envName/rollback",
  "/api/projects/:project/sandbox/deploy",
  "/api/projects/:project/sandbox/promote-to-byoc",
] as const;

export function createApprovalReleaseMiddleware() {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  // AD-V8: after a gated action, a consumed approval whose action failed is released for the same bound retry.
  for (const path of APPROVAL_GATED_ROUTES) {
    router.use(path, async (c, next) => {
      await next();
      if (!approvalLeases.has(c.req.raw)) return;
      const failed = await actionFailed(c.res);
      await settleApprovalLease(c.env, c.req.raw, failed, `the action answered HTTP ${c.res.status}`);
    });
  }

  return router;
}
