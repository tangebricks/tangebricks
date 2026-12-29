// Issue #218: a project's audit log and its retention and redaction settings, moved from index.ts.
import { Hono } from "hono";
import { z } from "zod";
import type { D1Like } from "@tangebricks/sdk";
import { PROJECT_SLUG_PATTERN } from "@tangebricks/blueprint";
import { authorizeProjectAccess, queryStudioAuditLogs, recordStudioAuditLog, resolveStudioCaller } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";

// --- Project Audit Logs & Configurable Data/Log Retention + Redaction Settings (Story 8.2) ---

const handleGetProjectAuditLogs = async (c: import("hono").Context<{ Bindings: StudioApiEnv }>) => {
  const resolved = await resolveStudioCaller(c.env, c.req.raw);
  if (!resolved.ok) {
    return c.json({ error: resolved.error }, 401);
  }

  const project = c.req.param("project") ?? "";
  if (!PROJECT_SLUG_PATTERN.test(project)) {
    return c.json(
      {
        error: {
          code: "INVALID_PROJECT_SLUG",
          message: `Invalid project slug "${project}"`,
        },
      },
      400,
    );
  }

  const db = c.env.STUDIO_DB;
  await ensureStudioD1Schema(db);

  const authz = await authorizeProjectAccess(db, resolved.caller, project, "read", c.req.query("orgId") ?? c.req.header("x-org-id"));
  if (!authz.ok) {
    return c.json({ error: authz.error }, authz.status);
  }

  const actionFilter = c.req.query("action") ?? undefined;
  const limitRaw = c.req.query("limit");
  const limit = limitRaw ? Number(limitRaw) : undefined;

  const entries = await queryStudioAuditLogs(db, {
    orgId: authz.orgId,
    projectId: project,
    ...(actionFilter ? { action: actionFilter } : {}),
    ...(limit && Number.isFinite(limit) ? { limit } : {}),
  });

  return c.json(
    {
      project,
      orgId: authz.orgId,
      entries,
      logs: entries,
      auditLogs: entries,
    },
    200,
  );
};

const ProjectRetentionSettingsBodySchema = z.object({
  orgId: z.string().min(1).max(128).optional(),
  envName: z.enum(["default", "preview", "production"]).optional(),
  runRetentionDays: z.number().int().min(1).max(90).optional(),
  telemetryRetentionDays: z.number().int().min(1).max(30).optional(),
  captureStepIoInProd: z.boolean().optional(),
  additionalRedactKeys: z.array(z.string().min(1).max(128)).max(100).optional(),
});

interface RetentionSettingRow {
  project_id: string;
  org_id: string;
  env_name: string;
  run_retention_days: number;
  telemetry_retention_days: number;
  capture_step_io_in_prod: number;
  additional_redact_keys_json: string;
  updated_by: string;
  updated_at: string;
}

const loadProjectRetentionSettingsPayload = async (db: D1Like, project: string, orgId: string, requestedEnv?: "default" | "preview" | "production") => {
  const rowsRes = await db
    .prepare(
      `SELECT project_id, org_id, env_name, run_retention_days, telemetry_retention_days,
              capture_step_io_in_prod, additional_redact_keys_json, updated_by, updated_at
       FROM project_retention_settings
       WHERE project_id = ?`,
    )
    .bind(project)
    .all<RetentionSettingRow>();

  const byEnv = new Map<string, RetentionSettingRow>();
  for (const r of rowsRes.results ?? []) {
    byEnv.set(r.env_name, r);
  }

  const parseRow = (row: RetentionSettingRow | undefined, fallbackEnv: string) => {
    let keys: string[] = [];
    if (row?.additional_redact_keys_json) {
      try {
        const parsed = JSON.parse(row.additional_redact_keys_json);
        if (Array.isArray(parsed)) {
          keys = parsed.map((k) => String(k).trim()).filter(Boolean);
        }
      } catch {
        keys = [];
      }
    }
    return {
      project,
      orgId: row?.org_id ?? orgId,
      envName: row?.env_name ?? fallbackEnv,
      runRetentionDays: Number(row?.run_retention_days ?? 14),
      telemetryRetentionDays: Number(row?.telemetry_retention_days ?? 7),
      captureStepIoInProd: row ? Boolean(row.capture_step_io_in_prod) : true,
      additionalRedactKeys: keys,
      updatedBy: row?.updated_by ?? "system",
      updatedAt: row?.updated_at ?? null,
    };
  };

  const defaultCfg = parseRow(byEnv.get("default"), "default");
  const previewCfg = byEnv.has("preview") ? parseRow(byEnv.get("preview"), "preview") : { ...defaultCfg, envName: "preview" };
  const productionCfg = byEnv.has("production") ? parseRow(byEnv.get("production"), "production") : { ...defaultCfg, envName: "production" };

  const active = requestedEnv === "preview" ? previewCfg : requestedEnv === "production" ? productionCfg : defaultCfg;

  return {
    ok: true as const,
    ...active,
    settings: active,
    environments: {
      default: defaultCfg,
      preview: previewCfg,
      production: productionCfg,
    },
  };
};

const handleUpdateProjectRetentionSettings = async (c: import("hono").Context<{ Bindings: StudioApiEnv }>) => {
  const resolved = await resolveStudioCaller(c.env, c.req.raw);
  if (!resolved.ok) {
    return c.json({ error: resolved.error }, 401);
  }

  const project = c.req.param("project") ?? "";
  if (!PROJECT_SLUG_PATTERN.test(project)) {
    return c.json(
      {
        error: {
          code: "INVALID_PROJECT_SLUG",
          message: `Invalid project slug "${project}"`,
        },
      },
      400,
    );
  }

  const db = c.env.STUDIO_DB;
  await ensureStudioD1Schema(db);

  const rawBody = await c.req.json().catch(() => null);
  const parsedBody = ProjectRetentionSettingsBodySchema.safeParse(rawBody);

  const authz = await authorizeProjectAccess(
    db,
    resolved.caller,
    project,
    "mutate",
    (parsedBody.success ? parsedBody.data.orgId : undefined) ?? c.req.query("orgId") ?? c.req.header("x-org-id"),
    "edit",
  );
  if (!authz.ok) {
    await recordStudioAuditLog(db, {
      orgId: authz.orgId,
      projectId: project,
      actorType: resolved.caller.author.type,
      actorId: resolved.caller.author.id,
      action: "project.retention_settings.update",
      status: "forbidden",
      targetRef: project,
      details: { code: authz.error.code, role: authz.role },
      request: c.req.raw,
    });
    return c.json({ error: authz.error }, authz.status);
  }

  if (!parsedBody.success) {
    return c.json(
      {
        error: {
          code: "INVALID_RETENTION_SETTINGS",
          message: parsedBody.error.issues.map((i) => i.message).join("; "),
          issues: parsedBody.error.issues,
        },
      },
      400,
    );
  }

  const data = parsedBody.data;
  const envName = data.envName ?? "default";
  const currentPayload = await loadProjectRetentionSettingsPayload(db, project, authz.orgId, envName);

  const runRetentionDays = data.runRetentionDays ?? currentPayload.runRetentionDays ?? 14;
  const telemetryRetentionDays = data.telemetryRetentionDays ?? currentPayload.telemetryRetentionDays ?? 7;
  const captureStepIoInProd = data.captureStepIoInProd ?? currentPayload.captureStepIoInProd ?? true;
  const additionalRedactKeys = Array.from(
    new Set((data.additionalRedactKeys ?? currentPayload.additionalRedactKeys ?? []).map((k) => k.trim()).filter(Boolean)),
  );
  const nowIso = new Date().toISOString();

  await db
    .prepare(
      `INSERT INTO project_retention_settings (
         project_id, org_id, env_name, run_retention_days, telemetry_retention_days,
         capture_step_io_in_prod, additional_redact_keys_json, updated_by, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, env_name) DO UPDATE SET
         org_id = excluded.org_id,
         run_retention_days = excluded.run_retention_days,
         telemetry_retention_days = excluded.telemetry_retention_days,
         capture_step_io_in_prod = excluded.capture_step_io_in_prod,
         additional_redact_keys_json = excluded.additional_redact_keys_json,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`,
    )
    .bind(
      project,
      authz.orgId,
      envName,
      runRetentionDays,
      telemetryRetentionDays,
      captureStepIoInProd ? 1 : 0,
      JSON.stringify(additionalRedactKeys),
      resolved.caller.author.id,
      nowIso,
    )
    .run();

  await recordStudioAuditLog(db, {
    orgId: authz.orgId,
    projectId: project,
    actorType: resolved.caller.author.type,
    actorId: resolved.caller.author.id,
    action: "project.retention_settings.update",
    status: "succeeded",
    targetRef: project,
    details: {
      envName,
      runRetentionDays,
      telemetryRetentionDays,
      captureStepIoInProd,
      additionalRedactKeys,
    },
    request: c.req.raw,
  });

  const updatedPayload = await loadProjectRetentionSettingsPayload(db, project, authz.orgId, envName);
  return c.json(updatedPayload, 200);
};

export function createProjectSettingsRoutes(): Hono<{ Bindings: StudioApiEnv }> {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  router.get("/api/projects/:project/audit-logs", handleGetProjectAuditLogs);
  router.get("/api/projects/:project/audit-log", handleGetProjectAuditLogs);

  router.get("/api/projects/:project/settings/retention", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project") ?? "";
    if (!PROJECT_SLUG_PATTERN.test(project)) {
      return c.json(
        {
          error: {
            code: "INVALID_PROJECT_SLUG",
            message: `Invalid project slug "${project}"`,
          },
        },
        400,
      );
    }

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const authz = await authorizeProjectAccess(db, resolved.caller, project, "read", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const envQuery = c.req.query("env") ?? c.req.query("envName");
    const requestedEnv = envQuery === "preview" || envQuery === "production" || envQuery === "default" ? envQuery : undefined;

    const payload = await loadProjectRetentionSettingsPayload(db, project, authz.orgId, requestedEnv);
    return c.json(payload, 200);
  });

  router.put("/api/projects/:project/settings/retention", handleUpdateProjectRetentionSettings);
  router.patch("/api/projects/:project/settings/retention", handleUpdateProjectRetentionSettings);

  return router;
}
