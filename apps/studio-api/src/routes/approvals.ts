// Issue #218: the approval requests of a project, moved from index.ts: the list, approve and reject.
import { Hono } from "hono";
import { PROJECT_SLUG_PATTERN } from "@tangebricks/blueprint";
import { decideApprovalRequest, listApprovalRequests, sessionReviewerRefusal } from "../approvals.ts";
import type { ApprovalStatus } from "../approvals.ts";
import { accountAsSeen, seesPrivateDetails } from "../audit-details.ts";
import { authorizeProjectAccess, canMutateProject, recordStudioAuditLog, resolveStudioCaller } from "../auth.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { inboxTargetOf } from "../inbox-events.ts";
import { phoneApproveRefusal } from "../phone-decisions.ts";
import { recordedAfter } from "../recorded-after.ts";

export function createApprovalRoutes() {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  // AD-V8: approval requests for destructive actions an MCP agent asked for. Listing is a read; approving and
  // rejecting are a Studio session user's action with editor+ (builder, admin, owner). An MCP token is refused.
  router.get("/api/projects/:project/approvals", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }
    const project = c.req.param("project");
    if (!PROJECT_SLUG_PATTERN.test(project)) {
      return c.json({ error: { code: "INVALID_PROJECT_SLUG", message: `Invalid project slug "${project}"` } }, 400);
    }
    const authz = await authorizeProjectAccess(c.env.STUDIO_DB, resolved.caller, project, "read", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }
    const statusParam = c.req.query("status");
    const allowedStatuses: readonly ApprovalStatus[] = ["pending", "approved", "rejected", "consumed", "expired"];
    const status = allowedStatuses.find((s) => s === statusParam);
    const approvals = await listApprovalRequests(c.env.STUDIO_DB, authz.orgId, project, status);
    const details = seesPrivateDetails(resolved.caller, authz.role);
    return c.json({ project, approvals: approvals.map((approval) => ({ ...approval, summary: accountAsSeen(approval.summary, details) })) }, 200);
  });

  const handleApprovalDecision =
    (decision: "approved" | "rejected") =>
    async (c: { req: { raw: Request; param(name: string): string; header(name: string): string | undefined }; env: StudioApiEnv }) => {
      const auditAction = decision === "approved" ? "project.approval.approve" : "project.approval.reject";
      const resolved = await resolveStudioCaller(c.env, c.req.raw);
      if (!resolved.ok) {
        return Response.json({ error: resolved.error }, { status: 401 });
      }
      const project = c.req.param("project");
      const approvalId = c.req.param("approvalId");
      if (!PROJECT_SLUG_PATTERN.test(project)) {
        return Response.json({ error: { code: "INVALID_PROJECT_SLUG", message: `Invalid project slug "${project}"` } }, { status: 400 });
      }
      const caller = resolved.caller;
      const notReviewer = sessionReviewerRefusal(caller);
      if (notReviewer || caller.kind !== "session") {
        if (caller.kind === "mcp_token") {
          await recordStudioAuditLog(c.env.STUDIO_DB, {
            orgId: caller.orgId,
            projectId: project,
            actorType: caller.author.type,
            actorId: caller.author.id,
            action: auditAction,
            status: "forbidden",
            details: { code: "APPROVAL_SESSION_REQUIRED", approvalId },
          });
        }
        return Response.json(notReviewer, { status: 403 });
      }
      const authz = await authorizeProjectAccess(c.env.STUDIO_DB, caller, project, "mutate", c.req.header("x-org-id"));
      if (!authz.ok) {
        await recordStudioAuditLog(c.env.STUDIO_DB, {
          orgId: authz.orgId,
          projectId: project,
          actorType: caller.author.type,
          actorId: caller.author.id,
          action: auditAction,
          status: "forbidden",
          details: { code: authz.error.code, role: authz.role, approvalId },
        });
        return Response.json({ error: authz.error }, { status: authz.status });
      }
      if (!canMutateProject(authz.role)) {
        return Response.json({ error: { code: "FORBIDDEN_ROLE", message: "Caller lacks mutate permission for project" } }, { status: 403 });
      }
      const fromPhone =
        decision === "approved"
          ? await phoneApproveRefusal({ db: c.env.STUDIO_DB, request: c.req.raw, orgId: authz.orgId, project, actor: caller.author, approvalId })
          : null;
      if (fromPhone) return Response.json(fromPhone, { status: 403 });
      const decided = await decideApprovalRequest(
        c.env.STUDIO_DB,
        {
          orgId: authz.orgId,
          projectId: project,
          approvalId,
          decision,
          userId: caller.userId,
        },
        { inbox: inboxTargetOf(c) },
      );
      // The decision stands whatever its log entry does (recorded-after.ts).
      const recorded = await recordedAfter(() =>
        recordStudioAuditLog(c.env.STUDIO_DB, {
          orgId: authz.orgId,
          projectId: project,
          actorType: caller.author.type,
          actorId: caller.author.id,
          action: auditAction,
          status: decided.ok ? "succeeded" : "refused",
          details: {
            approvalId,
            ...(decided.ok ? { gatedAction: decided.approval.action, env: decided.approval.env } : { code: decided.body.error.code }),
          },
        }),
      );
      if (!decided.ok) {
        return Response.json(decided.body, { status: decided.status });
      }
      const summary = accountAsSeen(decided.approval.summary, seesPrivateDetails(caller, authz.role));
      return Response.json({ project, approval: { ...decided.approval, summary }, ...recorded }, { status: 200 });
    };

  router.post("/api/projects/:project/approvals/:approvalId/approve", handleApprovalDecision("approved"));
  router.post("/api/projects/:project/approvals/:approvalId/reject", handleApprovalDecision("rejected"));

  return router;
}
