// Issue #218: onboarding events and their funnel, and the beta cohort, moved from index.ts. The /api/admin routes are for
// platform operators only.
import { Hono } from "hono";
import { z } from "zod";
import { authorizeOrgTokenCustody } from "../org-token-custody.ts";
import { seesPrivateDetails, withoutPrivateDetails } from "../audit-details.ts";
import { chooseSessionCreateOrg, recordStudioAuditLog, refuseNonPlatformOperator, resolveStudioCaller } from "../auth.ts";
import { CohortProvisionRequestSchema, computeCohortBetaMetrics, provisionBetaCohortPartners } from "../beta-readiness.ts";
import { refuseOtherOrgProject } from "../project-org.ts";
import { FunnelLabelSchema, FunnelMetadataSchema } from "../security/funnel-metadata.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { STUDIO_ONBOARDING_STEPS, computeOnboardingFunnelAnalytics, listStudioOnboardingEvents, recordStudioOnboardingEvent } from "../security/token-vault.ts";
import type { StudioOnboardingStep } from "../security/token-vault.ts";

const StudioOnboardingEventBodySchema = z.object({
  step: z.enum(STUDIO_ONBOARDING_STEPS),
  projectId: z.string().min(1).max(128).optional(),
  project: z.string().min(1).max(128).optional(),
  orgId: z.string().min(1).max(128).optional(),
  templateId: FunnelLabelSchema.optional(),
  source: FunnelLabelSchema.optional(),
  metadata: FunnelMetadataSchema.optional(),
});

export function createOnboardingRoutes() {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  router.post("/api/orgs/:orgId/onboarding-events", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const orgId = c.req.param("orgId");
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const authz = await authorizeOrgTokenCustody(db, resolved.caller, orgId, "read");
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const parsed = StudioOnboardingEventBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        {
          error: {
            code: "INVALID_ONBOARDING_EVENT",
            issues: parsed.error.issues,
          },
        },
        400,
      );
    }

    const namedProject = parsed.data.projectId ?? parsed.data.project;
    if (namedProject) {
      const refusal = await refuseOtherOrgProject(db, orgId, namedProject);
      if (refusal) return c.json({ error: refusal.error }, refusal.status);
    }

    const event = await recordStudioOnboardingEvent(db, {
      orgId,
      projectId: parsed.data.projectId ?? parsed.data.project ?? null,
      actorId: resolved.caller.author.id,
      step: parsed.data.step,
      templateId: parsed.data.templateId ?? null,
      source: parsed.data.source ?? null,
      metadata: parsed.data.metadata ?? null,
    });

    return c.json({ ok: true, event }, 201);
  });

  router.get("/api/orgs/:orgId/onboarding-events", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const orgId = c.req.param("orgId");
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const authz = await authorizeOrgTokenCustody(db, resolved.caller, orgId, "read");
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const stepParam = c.req.query("step") as StudioOnboardingStep | undefined;
    const projectIdParam = c.req.query("projectId") ?? c.req.query("project") ?? undefined;
    const events = await listStudioOnboardingEvents(db, {
      orgId,
      step: stepParam,
      projectId: projectIdParam,
    });

    return c.json({ orgId, events: seesPrivateDetails(resolved.caller, authz.role) ? events : withoutPrivateDetails(events) }, 200);
  });

  router.post("/api/onboarding/events", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const parsed = StudioOnboardingEventBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        {
          error: {
            code: "INVALID_ONBOARDING_EVENT",
            issues: parsed.error.issues,
          },
        },
        400,
      );
    }

    // Story 16: an MCP token records only in its own org; a session's client-sent org only selects among its own orgs.
    let orgId: string;
    if (resolved.caller.kind === "mcp_token") {
      orgId = resolved.caller.orgId;
    } else {
      const chosen = await chooseSessionCreateOrg(
        db,
        resolved.caller.userId,
        parsed.data.orgId ?? c.req.query("orgId") ?? c.req.header("x-org-id") ?? undefined,
      );
      if (!chosen.ok) {
        return c.json({ error: chosen.error }, chosen.status);
      }
      orgId = chosen.orgId;
    }

    const authz = await authorizeOrgTokenCustody(db, resolved.caller, orgId, "read", {
      allowMcpToken: true,
    });
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    // A named project must belong to that org (or have no row yet); an event is never filed against another org's project.
    const eventProjectId = parsed.data.projectId ?? parsed.data.project ?? null;
    if (eventProjectId) {
      const projectRow = await db.prepare("SELECT org_id FROM projects WHERE project_id = ? LIMIT 1").bind(eventProjectId).first<{ org_id: string }>();
      if ((projectRow && projectRow.org_id !== orgId) || (resolved.caller.kind === "mcp_token" && eventProjectId !== resolved.caller.projectId)) {
        return c.json({ error: { code: "FORBIDDEN_PROJECT", message: "Project belongs to another organization or token" } }, 403);
      }
    }

    const event = await recordStudioOnboardingEvent(db, {
      orgId,
      projectId: parsed.data.projectId ?? parsed.data.project ?? null,
      actorId: resolved.caller.author.id,
      step: parsed.data.step,
      templateId: parsed.data.templateId ?? null,
      source: parsed.data.source ?? null,
      metadata: parsed.data.metadata ?? null,
    });

    return c.json({ ok: true, event }, 201);
  });

  router.get("/api/admin/onboarding-funnel", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    // Story 16: platform operators only (PX_PLATFORM_OPERATORS); MCP tokens never.
    const operatorRefusal = refuseNonPlatformOperator(c.env, resolved.caller);
    if (operatorRefusal) {
      return c.json({ error: operatorRefusal }, 403);
    }

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    // A platform operator may read one org's funnel (query `orgId`) or every org's.
    const requestedOrgId = c.req.query("orgId") ?? undefined;

    const report = await computeOnboardingFunnelAnalytics(db, {
      orgId: requestedOrgId,
    });

    return c.json(report, 200);
  });

  router.post("/api/admin/beta-cohort/provision", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    // Story 16: platform operators only (PX_PLATFORM_OPERATORS); MCP tokens never.
    const operatorRefusal = refuseNonPlatformOperator(c.env, resolved.caller);
    if (operatorRefusal) {
      return c.json({ error: operatorRefusal }, 403);
    }

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const rawBody = await c.req.json().catch(() => null);
    const parsed = CohortProvisionRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: {
            code: "INVALID_COHORT_PROVISION_REQUEST",
            message: parsed.error.issues.map((i) => i.message).join("; "),
            issues: parsed.error.issues,
          },
        },
        400,
      );
    }

    const outcome = await provisionBetaCohortPartners(db, parsed.data);
    if (!outcome.ok) {
      return c.json({ error: outcome.error }, outcome.status);
    }

    await recordStudioAuditLog(db, {
      orgId: outcome.partners[0]?.orgId ?? "org_default",
      actorType: resolved.caller.author.type,
      actorId: resolved.caller.author.id,
      action: "beta_cohort.provision",
      status: "succeeded",
      targetRef: outcome.cohortId,
      details: {
        cohortId: outcome.cohortId,
        partnerCount: outcome.partners.length,
        composition: outcome.metrics.composition,
      },
      request: c.req.raw,
    });

    return c.json(outcome, 201);
  });

  router.get("/api/admin/beta-metrics", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    // Story 16: platform operators only (PX_PLATFORM_OPERATORS); MCP tokens never.
    const operatorRefusal = refuseNonPlatformOperator(c.env, resolved.caller);
    if (operatorRefusal) {
      return c.json({ error: operatorRefusal }, 403);
    }

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const cohortId = c.req.query("cohortId") ?? "cohort-1";
    const metrics = await computeCohortBetaMetrics(db, { cohortId });
    return c.json(metrics, 200);
  });

  return router;
}
