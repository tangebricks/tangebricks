// Issue #218: an environment's structured logs (story 6.3), read and ingested, moved from index.ts.
import { Hono } from "hono";
import { readProjectLogs } from "../telemetry-reads.ts";
import { PROJECT_SLUG_PATTERN } from "@tangebricks/blueprint";
import { getBlueprintStub } from "../blueprint-stub.ts";
import { heldProject, projectSecrets, signingSecretNotConfigured } from "../project-signing.ts";
import { writeReport } from "../telemetry-scope.ts";
import { authorizeProjectAccess, resolveStudioCaller } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { decryptSecretValue } from "../secrets-vault.ts";
import { DeployEnvNameSchema } from "../../../../packages/deploy/src/target.ts";
import { LogLevelSchema, insertStructuredLog } from "@tangebricks/telemetry";
import type { LogLevel, RawStructuredLogInput, StructuredLogEntry, TelemetryIdClaim } from "@tangebricks/telemetry";

// --- Story 6.3: Structured Logs & Errors Panel Routes ---

const handleStudioLogsRead = async (c: import("hono").Context<{ Bindings: StudioApiEnv }>) => {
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

  const parsedEnvName = DeployEnvNameSchema.safeParse(c.req.param("envName"));
  if (!parsedEnvName.success) {
    return c.json(
      {
        error: {
          code: "INVALID_ENVIRONMENT_NAME",
          message: "Environment must be 'preview' or 'production'.",
        },
      },
      400,
    );
  }
  const envName = parsedEnvName.data;

  const db = c.env.STUDIO_DB;
  await ensureStudioD1Schema(db);

  const authz = await authorizeProjectAccess(db, resolved.caller, project, "read", c.req.query("orgId") ?? c.req.header("x-org-id"));
  if (!authz.ok) {
    return c.json({ error: authz.error }, authz.status);
  }

  const telemetrySecret = (await projectSecrets(c.env, project, authz.orgId))?.controlPlane;
  if (!telemetrySecret) {
    return signingSecretNotConfigured();
  }

  // The read is confined to the authorised project (story 1.4).
  const workerRes = await readProjectLogs({
    db,
    project,
    envName,
    search: new URL(c.req.url).search,
    telemetrySecret,
  });

  if (!workerRes) {
    return c.json(
      {
        error: {
          code: "LOGS_ROUTE_NOT_FOUND",
          message: "Worker /__px/logs handler did not match",
        },
      },
      404,
    );
  }

  const body = (await workerRes.json()) as Record<string, unknown>;
  if (workerRes.status !== 200) {
    return c.json(body, workerRes.status as 400 | 401 | 403 | 500);
  }

  return c.json(
    {
      ...body,
      project,
      envName,
    },
    200,
  );
};

const handleStudioLogsIngest = async (c: import("hono").Context<{ Bindings: StudioApiEnv }>) => {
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

  const parsedEnvName = DeployEnvNameSchema.safeParse(c.req.param("envName"));
  if (!parsedEnvName.success) {
    return c.json(
      {
        error: {
          code: "INVALID_ENVIRONMENT_NAME",
          message: "Environment must be 'preview' or 'production'.",
        },
      },
      400,
    );
  }
  const envName = parsedEnvName.data;

  const db = c.env.STUDIO_DB;
  await ensureStudioD1Schema(db);

  const rawBody = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;

  const authz = await authorizeProjectAccess(
    db,
    resolved.caller,
    project,
    "mutate",
    (typeof rawBody.orgId === "string" ? rawBody.orgId : undefined) ?? c.req.query("orgId") ?? c.req.header("x-org-id"),
  );
  if (!authz.ok) {
    return c.json({ error: authz.error }, authz.status);
  }

  const secretValues = new Set<string>();
  if (Array.isArray(rawBody.secretValues)) {
    for (const sv of rawBody.secretValues) {
      if (typeof sv === "string" && sv.trim().length >= 3) {
        secretValues.add(sv);
      }
    }
  }

  const vaultRows = await db
    .prepare("SELECT ref, ciphertext_b64, iv_b64 FROM studio_secret_vault WHERE project_id = ? AND status = 'valid'")
    .bind(project)
    .all<{ ref: string; ciphertext_b64: string; iv_b64: string }>();
  const vaultKeySecret = c.env.PX_VAULT_KEY ?? c.env.BETTER_AUTH_SECRET;
  for (const row of vaultRows.results ?? []) {
    try {
      const plain = await decryptSecretValue(row.ciphertext_b64, row.iv_b64, vaultKeySecret);
      if (plain.trim().length >= 3) {
        secretValues.add(plain);
      }
    } catch {
      // Ignore unseal errors
    }
  }

  const rawEntries: Array<Record<string, unknown>> = Array.isArray(rawBody.entries)
    ? (rawBody.entries as Array<Record<string, unknown>>)
    : Array.isArray(rawBody.logs)
      ? (rawBody.logs as Array<Record<string, unknown>>)
      : [rawBody];

  const insertedEntries: StructuredLogEntry[] = [];

  // Story 1.4: every log line names its workspace; a batch with a line that does not is refused whole.
  const unnamed = rawEntries.some(
    (item) =>
      item &&
      typeof item === "object" &&
      typeof item.message === "string" &&
      item.message.trim() &&
      !(typeof item.workspaceId === "string" && item.workspaceId.trim()),
  );
  if (unnamed) {
    return c.json({ error: { code: "WORKSPACE_ID_REQUIRED", message: "Every log entry must name its workspaceId; nothing was written." } }, 400);
  }

  const reporter = await heldProject(db, project, authz.orgId);
  const rows: TelemetryIdClaim[] = [];
  const refused = await writeReport(db, project, reporter, rows, async () => {
    for (const item of rawEntries) {
      if (!item || typeof item !== "object") continue;
      const parsedLevel = LogLevelSchema.safeParse(item.level ?? "info");
      const level: LogLevel = parsedLevel.success ? parsedLevel.data : "info";
      const message = typeof item.message === "string" ? item.message : "";
      if (!message.trim()) continue;

      const entryInput: RawStructuredLogInput = {
        ...(typeof item.logId === "string" ? { logId: item.logId } : {}),
        ...(typeof item.ts === "string" ? { ts: item.ts } : {}),
        level,
        message,
        runId: typeof item.runId === "string" ? item.runId : null,
        workflowId: typeof item.workflowId === "string" ? item.workflowId : null,
        revision: typeof item.revision === "number" ? item.revision : null,
        nodeId: typeof item.nodeId === "string" ? item.nodeId : null,
        brickId: typeof item.brickId === "string" ? item.brickId : null,
        workspaceId: typeof item.workspaceId === "string" ? item.workspaceId : null,
        requestId: typeof item.requestId === "string" ? item.requestId : null,
        fields: typeof item.fields === "object" && item.fields !== null && !Array.isArray(item.fields) ? (item.fields as Record<string, unknown>) : {},
        errorStack: typeof item.errorStack === "string" ? item.errorStack : null,
        envName,
      };

      const persisted = await insertStructuredLog(db, entryInput, { secretValues }, { projectId: project });
      insertedEntries.push(persisted);
      rows.push({ table: "px_logs", id: persisted.logId, workspaceId: persisted.workspaceId ?? null, projectId: project });
    }
  });
  if (refused) return refused;

  let broadcastedCount = 0;
  if (insertedEntries.length > 0) {
    const stub = getBlueprintStub(c.env, project);
    const doRes = await stub.fetch(`http://blueprint-do/log-broadcast?project=${encodeURIComponent(project)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        envName,
        entries: insertedEntries,
      }),
    });
    if (doRes.ok) {
      const doBody = (await doRes.json()) as { broadcastedCount?: number };
      broadcastedCount = doBody.broadcastedCount ?? 0;
    }
  }

  return c.json(
    {
      ok: true,
      project,
      envName,
      ingestedCount: insertedEntries.length,
      broadcastedCount,
      logs: insertedEntries,
    },
    201,
  );
};

export function createLogRoutes() {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  for (const logsRoutePath of ["/api/projects/:project/environments/:envName/logs", "/api/projects/:project/environments/:envName/data/logs"] as const) {
    router.get(logsRoutePath, handleStudioLogsRead);
    router.post(logsRoutePath, handleStudioLogsIngest);
  }

  return router;
}
