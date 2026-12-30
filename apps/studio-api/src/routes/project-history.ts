// Issue #218: a project's history, moved from index.ts: revisions, diff, revert, export, import, snapshots, and the
// socket that tells the editor about new revisions.
import { Hono } from "hono";
import { z } from "zod";
import { sha256Hex } from "@tangebricks/assembler";
import type { Catalog } from "@tangebricks/assembler";
import { PROJECT_SLUG_PATTERN, computeSemanticDiff, createEmptyBlueprint, parseBlueprintBundle } from "@tangebricks/blueprint";
import { createDurableObjectBlueprintClient, summarizeSemanticDiff } from "@tangebricks/mcp-server";
import { allowedOriginsFromEnv, checkWebSocketOrigin } from "@tangebricks/sdk";
import { gateDestructiveAction, revertApprovalBinding } from "../approval-gate.ts";
import { authorizeProjectAccess, recordStudioAuditLog, resolveStudioCaller } from "../auth.ts";
import type { ImportBundleInput, RevertInput, StudioApiEnv } from "../blueprint-do.ts";
import { getBlueprintStub } from "../blueprint-stub.ts";
import { describeChange } from "../change-approval.ts";
import { changeAuditStatus, recordedAfter } from "../recorded-after.ts";
import { AuthorSchema, resolveEffectiveAuthor } from "../request-author.ts";
import { recordStudioOnboardingEvent } from "../security/token-vault.ts";
import { recordProjectTemplate } from "../template-sample-data.ts";
import { getStarterTemplate } from "../templates.ts";

const RevertBodySchema = z.strictObject({
  targetRevision: z.number().int().min(0),
  baseRevision: z.number().int().min(0).optional(),
  author: AuthorSchema.optional(),
  orgId: z.string().min(1).max(128).optional(),
  approvalId: z.string().min(1).max(128).optional(),
});

const ImportBodySchema = z.strictObject({
  bundle: z.unknown(),
  approvalId: z.string().min(1).max(128).optional(),
  author: AuthorSchema.optional(),
  mode: z.enum(["create", "replace"]).optional(),
  orgId: z.string().min(1).max(128).optional(),
  templateId: z.string().min(1).max(80).optional(),
});

/** What an import changes beside the diff's parts: the metadata fields, and the catalog version by value. */
function importedMetadataSummary(from: object = {}, to: object = {}): Record<string, unknown> {
  const [before, after] = [from as Record<string, unknown>, to as Record<string, unknown>];
  const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]))
    .sort();
  if (changed.length === 0) return {};
  const version = (value: unknown) => (typeof value === "string" ? value : "none");
  return {
    changedMetadata: changed.map((key) => (key === "catalogVersion" ? `catalogVersion (${version(before[key])} to ${version(after[key])})` : key)),
  };
}

export interface ProjectHistoryRoutesOptions {
  readonly catalog: Catalog;
}

export function createProjectHistoryRoutes({ catalog }: ProjectHistoryRoutesOptions) {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  router.get("/api/projects/:project/revisions", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project");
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

    const authz = await authorizeProjectAccess(c.env.STUDIO_DB, resolved.caller, project, "read", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const limit = c.req.query("limit");
    const beforeRevision = c.req.query("beforeRevision");
    const stub = getBlueprintStub(c.env, project);
    const targetUrl = new URL("http://blueprint-do/revisions");
    targetUrl.searchParams.set("project", project);
    if (limit !== undefined) {
      targetUrl.searchParams.set("limit", limit);
    }
    if (beforeRevision !== undefined) {
      targetUrl.searchParams.set("beforeRevision", beforeRevision);
    }

    const response = await stub.fetch(targetUrl.toString(), { method: "GET" });
    const body = (await response.json()) as Record<string, unknown>;
    return c.json(body, response.status as 200 | 400);
  });

  router.get("/api/projects/:project/revisions/:revision", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project");
    const revision = c.req.param("revision");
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

    const authz = await authorizeProjectAccess(c.env.STUDIO_DB, resolved.caller, project, "read", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const stub = getBlueprintStub(c.env, project);
    const targetUrl = new URL("http://blueprint-do/state");
    targetUrl.searchParams.set("project", project);
    targetUrl.searchParams.set("revision", revision);

    const response = await stub.fetch(targetUrl.toString(), { method: "GET" });
    const body = (await response.json()) as Record<string, unknown>;
    return c.json(body, response.status as 200 | 400 | 404);
  });

  router.get("/api/projects/:project/diff", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project");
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

    const authz = await authorizeProjectAccess(c.env.STUDIO_DB, resolved.caller, project, "read", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const from = c.req.query("from");
    const to = c.req.query("to");
    const stub = getBlueprintStub(c.env, project);
    const targetUrl = new URL("http://blueprint-do/diff");
    targetUrl.searchParams.set("project", project);
    if (from !== undefined) {
      targetUrl.searchParams.set("from", from);
    }
    if (to !== undefined) {
      targetUrl.searchParams.set("to", to);
    }

    const response = await stub.fetch(targetUrl.toString(), { method: "GET" });
    const body = (await response.json()) as Record<string, unknown>;
    return c.json(body, response.status as 200 | 400 | 404);
  });

  router.post("/api/projects/:project/revert", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project");
    if (!PROJECT_SLUG_PATTERN.test(project)) {
      return c.json(
        {
          error: {
            code: "VALIDATION_FAILED",
            issues: [
              {
                code: "INVALID_PROJECT_SLUG",
                path: "project",
                message: `Invalid project slug "${project}"`,
                suggestedFix: "Use a lowercase slug matching ^[a-z][a-z0-9-]{0,39}$",
              },
            ],
          },
        },
        422,
      );
    }

    const authz = await authorizeProjectAccess(c.env.STUDIO_DB, resolved.caller, project, "mutate", c.req.header("x-org-id"));
    if (!authz.ok) {
      await recordStudioAuditLog(c.env.STUDIO_DB, {
        orgId: authz.orgId,
        projectId: project,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "project.revert",
        status: "forbidden",
        details: { code: authz.error.code, role: authz.role },
      });
      return c.json({ error: authz.error }, authz.status);
    }

    let rawJson: unknown;
    try {
      rawJson = await c.req.json();
    } catch {
      await recordStudioAuditLog(c.env.STUDIO_DB, {
        orgId: authz.orgId,
        projectId: project,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "project.revert",
        status: "validation_failed",
        details: { code: "INVALID_JSON" },
      });
      return c.json(
        {
          error: {
            code: "VALIDATION_FAILED",
            issues: [
              {
                code: "INVALID_JSON",
                path: "body",
                message: "Request body must be valid JSON",
              },
            ],
          },
        },
        422,
      );
    }

    const parsedBody = RevertBodySchema.safeParse(rawJson);
    if (!parsedBody.success) {
      await recordStudioAuditLog(c.env.STUDIO_DB, {
        orgId: authz.orgId,
        projectId: project,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "project.revert",
        status: "validation_failed",
        details: { code: "INVALID_REQUEST" },
      });
      return c.json(
        {
          error: {
            code: "VALIDATION_FAILED",
            issues: parsedBody.error.issues.map((issue) => ({
              code: "INVALID_REQUEST",
              path: issue.path.join(".") || "body",
              message: issue.message,
              suggestedFix: "Provide { targetRevision: <number>, baseRevision?: <number>, author?: { type, id } }",
            })),
          },
        },
        422,
      );
    }

    // AD-V8: an MCP token's revert needs a Studio approval bound to this target and the current revision.
    const revertBinding = await revertApprovalBinding(c.env, project, parsedBody.data.targetRevision);
    const revertGate = await gateDestructiveAction(
      c,
      resolved.caller,
      {
        orgId: authz.orgId,
        projectId: project,
        action: "revert",
        target: String(parsedBody.data.targetRevision),
        ...revertBinding,
      },
      parsedBody.data.approvalId,
    );
    if (revertGate) return revertGate;

    const effectiveAuthor = resolveEffectiveAuthor(resolved.caller);
    const stub = getBlueprintStub(c.env, project);
    const payload: RevertInput = {
      project,
      orgId: authz.orgId,
      callerRole: authz.role,
      targetRevision: parsedBody.data.targetRevision,
      ...(parsedBody.data.baseRevision !== undefined ? { baseRevision: parsedBody.data.baseRevision } : {}),
      // An approval holds for the revision it was given for; the blueprint object checks it as it writes.
      ...(resolved.caller.kind === "mcp_token" ? { approvedRevision: revertBinding.blueprintRev } : {}),
      author: effectiveAuthor,
    };

    const response = await stub.fetch("http://blueprint-do/revert", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-studio-caller-role": authz.role,
      },
      body: JSON.stringify(payload),
    });

    const resultBody = (await response.json()) as Record<string, unknown>;
    const recorded = await recordedAfter(() =>
      recordStudioAuditLog(c.env.STUDIO_DB, {
        orgId: authz.orgId,
        projectId: project,
        actorType: effectiveAuthor.type,
        actorId: effectiveAuthor.id,
        action: "project.revert",
        status: changeAuditStatus(response.status),
        details: {
          httpStatus: response.status,
          targetRevision: parsedBody.data.targetRevision,
          revision: (resultBody.revision as number | undefined) ?? null,
        },
      }),
    );
    return c.json({ ...resultBody, ...recorded }, response.status as 200 | 403 | 409 | 422);
  });

  router.get("/api/projects/:project/export", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project");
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

    const authz = await authorizeProjectAccess(c.env.STUDIO_DB, resolved.caller, project, "read", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const revisionQuery = c.req.query("revision");
    const stub = getBlueprintStub(c.env, project);
    const targetUrl = new URL("http://blueprint-do/export");
    targetUrl.searchParams.set("project", project);
    if (revisionQuery !== undefined) {
      targetUrl.searchParams.set("revision", revisionQuery);
    }

    const response = await stub.fetch(targetUrl.toString(), { method: "GET" });
    const body = (await response.json()) as Record<string, unknown>;
    return c.json(body, response.status as 200 | 400 | 404 | 422);
  });

  router.post("/api/projects/:project/import", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project");
    if (!PROJECT_SLUG_PATTERN.test(project)) {
      return c.json(
        {
          error: {
            code: "VALIDATION_FAILED",
            issues: [
              {
                code: "INVALID_PROJECT_SLUG",
                path: "project",
                message: `Invalid project slug "${project}"`,
                suggestedFix: "Use a lowercase slug matching ^[a-z][a-z0-9-]{0,39}$",
              },
            ],
          },
        },
        422,
      );
    }

    const authz = await authorizeProjectAccess(c.env.STUDIO_DB, resolved.caller, project, "create", c.req.header("x-org-id"));
    if (!authz.ok) {
      await recordStudioAuditLog(c.env.STUDIO_DB, {
        orgId: authz.orgId,
        projectId: project,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "project.import",
        status: "forbidden",
        details: { code: authz.error.code, role: authz.role },
      });
      return c.json({ error: authz.error }, authz.status);
    }

    let rawJson: unknown;
    try {
      rawJson = await c.req.json();
    } catch {
      await recordStudioAuditLog(c.env.STUDIO_DB, {
        orgId: authz.orgId,
        projectId: project,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "project.import",
        status: "validation_failed",
        details: { code: "INVALID_JSON" },
      });
      return c.json(
        {
          error: {
            code: "VALIDATION_FAILED",
            issues: [
              {
                code: "INVALID_JSON",
                path: "body",
                message: "Request body must be valid JSON",
              },
            ],
          },
        },
        422,
      );
    }

    // Accept either { bundle, author?, mode? } or a direct saas.blueprint.json object
    const normalizedInput = typeof rawJson === "object" && rawJson !== null && "bundle" in rawJson ? rawJson : { bundle: rawJson };

    const parsedBody = ImportBodySchema.safeParse(normalizedInput);
    if (!parsedBody.success || parsedBody.data.bundle === undefined) {
      await recordStudioAuditLog(c.env.STUDIO_DB, {
        orgId: authz.orgId,
        projectId: project,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "project.import",
        status: "validation_failed",
        details: { code: "INVALID_REQUEST" },
      });
      return c.json(
        {
          error: {
            code: "VALIDATION_FAILED",
            issues: parsedBody.success
              ? [
                  {
                    code: "INVALID_REQUEST",
                    path: "bundle",
                    message: "bundle is required",
                    suggestedFix: "Provide { bundle: <saas.blueprint.json>, author?: { type, id }, mode?: 'create' | 'replace' }",
                  },
                ]
              : parsedBody.error.issues.map((issue) => ({
                  code: "INVALID_REQUEST",
                  path: issue.path.join(".") || "body",
                  message: issue.message,
                  suggestedFix: "Provide { bundle: <saas.blueprint.json>, author?: { type, id }, mode?: 'create' | 'replace' }",
                })),
          },
        },
        422,
      );
    }

    // AD-V8: an import replaces the whole blueprint (money settings included), so an MCP token's import needs a Studio
    // approval bound to the revision and a sha256 of the imported bundle. Session users are not gated.
    // What the import does follows from the project: with no blueprint yet it creates one, else it replaces it. That is
    // what the approver reads, and with the approved revision it is what the blueprint object holds the write to. An
    // import that can't run (a bundle that does not parse, mode "create" over a blueprint) is answered here and asks nobody.
    let approved: { mode: "create" | "replace"; approvedRevision: number } | null = null;
    if (resolved.caller.kind === "mcp_token") {
      const refuse = async (status: 409 | 422, error: Record<string, unknown>) => {
        await recordStudioAuditLog(c.env.STUDIO_DB, {
          orgId: authz.orgId,
          projectId: project,
          actorType: resolved.caller.author.type,
          actorId: resolved.caller.author.id,
          action: "project.import",
          status: changeAuditStatus(status),
          details: { httpStatus: status, revision: null },
        });
        return c.json({ error }, status);
      };
      const parsedBundle = parseBlueprintBundle(parsedBody.data.bundle, { targetProject: project, catalog });
      if (!parsedBundle.ok) return refuse(422, { code: "VALIDATION_FAILED", issues: parsedBundle.errors });
      const currentSnapshot = await createDurableObjectBlueprintClient(c.env.BLUEPRINT_DO).getProject(project);
      const approvedRevision = currentSnapshot?.revision ?? 0;
      if (parsedBody.data.mode === "create" && approvedRevision > 0) {
        return refuse(409, {
          code: "CONFLICT",
          message: `Project "${project}" already exists at revision ${approvedRevision}; use mode="replace" to overwrite`,
          baseRevision: 0,
          currentRevision: approvedRevision,
          conflicts: [],
          currentState: currentSnapshot?.state ?? null,
          interveningOps: [],
        });
      }
      approved = { mode: approvedRevision > 0 ? "replace" : "create", approvedRevision };
      const from = currentSnapshot?.state ?? null;
      const diff = computeSemanticDiff(from ?? createEmptyBlueprint(project), parsedBundle.state);
      const importGate = await gateDestructiveAction(
        c,
        resolved.caller,
        {
          orgId: authz.orgId,
          projectId: project,
          action: "import",
          target: approved.mode,
          blueprintRev: approvedRevision,
          // Story 8.12 review: a named template is part of what is approved (it decides the sandbox's sample rows).
          planFingerprint: await sha256Hex(
            JSON.stringify(
              parsedBody.data.templateId !== undefined ? { bundle: parsedBody.data.bundle, templateId: parsedBody.data.templateId } : parsedBody.data.bundle,
            ),
          ),
          summary: {
            mode: approved.mode,
            ...(parsedBody.data.templateId !== undefined ? { templateId: parsedBody.data.templateId } : {}),
            fromRevision: approvedRevision,
            ...importedMetadataSummary(currentSnapshot?.state.metadata, parsedBundle.state.metadata),
            importedSemanticHash: parsedBundle.semanticHash,
            ...(await describeChange(c.env.STUDIO_DB, project, diff, from, parsedBundle.state)),
            diff: summarizeSemanticDiff(diff),
          },
        },
        parsedBody.data.approvalId,
      );
      if (importGate) return importGate;
    }

    const effectiveAuthor = resolveEffectiveAuthor(resolved.caller);
    const stub = getBlueprintStub(c.env, project);
    const payload: ImportBundleInput = {
      project,
      orgId: authz.orgId,
      callerRole: authz.role,
      create: !authz.exists,
      bundle: parsedBody.data.bundle,
      author: effectiveAuthor,
      ...(approved ?? (parsedBody.data.mode !== undefined ? { mode: parsedBody.data.mode } : {})),
    };

    const response = await stub.fetch("http://blueprint-do/import", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-studio-caller-role": authz.role,
      },
      body: JSON.stringify(payload),
    });

    const resultBody = (await response.json()) as Record<string, unknown>;
    const writes: Array<() => Promise<unknown>> = [];
    if (response.status === 200) {
      const bundleRec =
        typeof parsedBody.data.bundle === "object" && parsedBody.data.bundle !== null ? (parsedBody.data.bundle as Record<string, unknown>) : {};
      const bundleMeta = typeof bundleRec.metadata === "object" && bundleRec.metadata !== null ? (bundleRec.metadata as Record<string, unknown>) : {};
      const sourceStr = typeof bundleMeta.source === "string" ? bundleMeta.source : "";
      const explicitTemplate = parsedBody.data.templateId ? getStarterTemplate(parsedBody.data.templateId) : undefined;
      const matchedTemplate =
        explicitTemplate ??
        getStarterTemplate(sourceStr.startsWith("presets/") ? sourceStr.slice("presets/".length) : sourceStr) ??
        (typeof bundleRec.project === "string" ? getStarterTemplate(bundleRec.project) : undefined);
      // Story 8.12: the template this blueprint now comes from, for its sandbox sample rows: the one the caller named, or
      // the preset the bundle says it came from (metadata.source "presets/<id>"), and only when the bundle is that
      // template (the same semantic hash, or that preset source). Anything else replaced the blueprint, so the record goes.
      const sourceTemplate = sourceStr.startsWith("presets/") ? getStarterTemplate(sourceStr.slice("presets/".length)) : null;
      const candidate = explicitTemplate ?? sourceTemplate ?? null;
      let recordedTemplate: string | null = null;
      if (candidate) {
        const imported = parseBlueprintBundle(parsedBody.data.bundle, { targetProject: project, catalog });
        const reference = parseBlueprintBundle({ ...candidate.bundle, project }, { targetProject: project, catalog });
        const sameBlueprint = imported.ok && reference.ok && imported.semanticHash === reference.semanticHash;
        if (sameBlueprint || sourceTemplate?.id === candidate.id) recordedTemplate = candidate.id;
      }
      writes.push(() =>
        recordProjectTemplate(
          c.env.STUDIO_DB,
          project,
          authz.orgId,
          recordedTemplate,
          typeof resultBody.revision === "number" ? resultBody.revision : null,
          new Date().toISOString(),
        ),
      );
      writes.push(() =>
        recordStudioOnboardingEvent(c.env.STUDIO_DB, {
          orgId: authz.orgId,
          projectId: project,
          actorId: effectiveAuthor.id,
          step: "project_created",
          templateId: matchedTemplate?.id ?? null,
          source: matchedTemplate ? "template" : "import",
          metadata: {
            templateId: matchedTemplate?.id ?? null,
            source: matchedTemplate ? "template" : "import",
            revision: (resultBody.revision as number | undefined) ?? null,
          },
          onlyOncePerProject: true,
        }),
      );
    }
    writes.push(() =>
      recordStudioAuditLog(c.env.STUDIO_DB, {
        orgId: authz.orgId,
        projectId: project,
        actorType: effectiveAuthor.type,
        actorId: effectiveAuthor.id,
        action: "project.import",
        status: changeAuditStatus(response.status),
        details: {
          httpStatus: response.status,
          revision: (resultBody.revision as number | undefined) ?? null,
        },
      }),
    );
    return c.json({ ...resultBody, ...(await recordedAfter(...writes)) }, response.status as 200 | 403 | 409 | 422);
  });

  router.get("/api/projects/:project/snapshots", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project");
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

    const authz = await authorizeProjectAccess(c.env.STUDIO_DB, resolved.caller, project, "read", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const stub = getBlueprintStub(c.env, project);
    const targetUrl = new URL("http://blueprint-do/snapshots");
    targetUrl.searchParams.set("project", project);

    const response = await stub.fetch(targetUrl.toString(), { method: "GET" });
    const body = (await response.json()) as Record<string, unknown>;
    return c.json(body, 200);
  });

  router.get("/api/projects/:project/ws", async (c) => {
    // Story 0.14 (C8): the socket is cookie-authenticated, so a browser page on another origin must not open it.
    const wsOriginRefusal = checkWebSocketOrigin(c.req.raw, allowedOriginsFromEnv(c.env));
    if (wsOriginRefusal) return wsOriginRefusal;
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project");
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

    const authz = await authorizeProjectAccess(c.env.STUDIO_DB, resolved.caller, project, "read", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const sinceRevision = c.req.query("sinceRevision");
    if (sinceRevision !== undefined) {
      const parsedSince = Number(sinceRevision);
      if (!Number.isInteger(parsedSince) || parsedSince < 0) {
        return c.json(
          {
            error: {
              code: "INVALID_REVISION",
              message: "sinceRevision must be a non-negative integer",
            },
          },
          400,
        );
      }
    }

    const upgradeHeader = c.req.header("Upgrade");
    if (!upgradeHeader || upgradeHeader.toLowerCase() !== "websocket") {
      return c.json(
        {
          error: {
            code: "UPGRADE_REQUIRED",
            message: "Expected Upgrade: websocket header",
          },
        },
        426,
      );
    }

    const stub = getBlueprintStub(c.env, project);
    const targetUrl = new URL("http://blueprint-do/ws");
    targetUrl.searchParams.set("project", project);
    // Story 11.15: the socket is tagged with the verified caller (for a token, the member it acts for), so removing that
    // member from the org closes it.
    targetUrl.searchParams.set("userId", resolved.caller.userId);
    if (resolved.caller.kind === "mcp_token") targetUrl.searchParams.set("tokenId", resolved.caller.tokenId);
    else targetUrl.searchParams.set("sessionId", resolved.caller.sessionId);
    if (sinceRevision !== undefined) {
      targetUrl.searchParams.set("sinceRevision", sinceRevision);
    }

    return stub.fetch(
      new Request(targetUrl.toString(), {
        method: "GET",
        headers: c.req.raw.headers,
      }),
    );
  });

  return router;
}
