// Issue #218: how a project's blueprint is changed, moved from index.ts: ops, the import of your own API, and proposals
// with their accept and reject.
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import type { Catalog } from "@tangebricks/assembler";
import { PROJECT_SLUG_PATTERN, classifyApplyRisk } from "@tangebricks/blueprint";
import type { ProposalRecord } from "@tangebricks/blueprint";
import { createDurableObjectBlueprintClient, proposalRequiredError } from "@tangebricks/mcp-server";
import { sessionReviewerRefusal } from "../approvals.ts";
import { authorizeProjectAccess, recordStudioAuditLog, resolveStudioCaller } from "../auth.ts";
import type { AcceptProposalInput, ApplyOpsInput, RejectProposalInput, StudioApiEnv } from "../blueprint-do.ts";
import { getBlueprintStub } from "../blueprint-stub.ts";
import { resolveConnectionRequests } from "../connection-requests.ts";
import {
  IMPORT_JSON_MAX_BYTES,
  IMPORT_SPEC_MAX_BYTES,
  IntegrationImportError,
  auditSpecUrl,
  buildIntegrationImportOp,
  previewIntegrationImport,
  readCappedText,
} from "../integration-import.ts";
import type { ImportPreview, ImportRequest, SpecFetchDeps } from "../integration-import.ts";
import { liveProductionForDescription, projectHasLiveProduction } from "../live-production.ts";
import { phoneAcceptRefusal } from "../phone-decisions.ts";
import { changeAuditStatus, recordedAfter } from "../recorded-after.ts";
import { AuthorSchema, resolveEffectiveAuthor } from "../request-author.ts";
import { recordStudioOnboardingEvent } from "../security/token-vault.ts";

const ApplyOpsBodySchema = z.strictObject({
  baseRevision: z.number().int().min(0).optional(),
  author: AuthorSchema.optional(),
  summary: z.string().max(240).optional(),
  mode: z.enum(["apply", "propose"]).optional(),
  proposalId: z.string().min(1).max(120).optional(),
  ops: z.array(z.unknown()).min(1).max(100),
  orgId: z.string().min(1).max(128).optional(),
});

const AcceptProposalBodySchema = z.strictObject({
  opIds: z.array(z.string().min(1)).optional(),
  author: AuthorSchema.optional(),
  orgId: z.string().min(1).max(128).optional(),
});

const RejectProposalBodySchema = z.strictObject({
  reason: z.string().max(500).optional(),
  author: AuthorSchema.optional(),
  orgId: z.string().min(1).max(128).optional(),
});

export interface ChangeRoutesOptions {
  readonly catalog: Catalog;
  readonly appOptions: {
    /** Story 6.13: what the spec-URL fetch of the API import runs on. */
    readonly integrationImport?: SpecFetchDeps;
  };
}

export function createChangeRoutes({ catalog, appOptions }: ChangeRoutesOptions) {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  router.post("/api/projects/:project/ops", async (c) => {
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
        action: "project.ops",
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
        action: "project.ops",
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

    const parsedBody = ApplyOpsBodySchema.safeParse(rawJson);
    if (!parsedBody.success) {
      await recordStudioAuditLog(c.env.STUDIO_DB, {
        orgId: authz.orgId,
        projectId: project,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "project.ops",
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
              suggestedFix: "Provide { author?: { type, id }, ops: [...] }",
            })),
          },
        },
        422,
      );
    }

    const effectiveAuthor = resolveEffectiveAuthor(resolved.caller);
    // AD-V8: an MCP token's edit is a proposal unless it asks to apply, and it may apply only preview-safe ops. The
    // decision keys on the verified caller kind; a Studio session user applies as before.
    const isAgentCaller = resolved.caller.kind === "mcp_token";
    const effectiveMode: "apply" | "propose" = parsedBody.data.mode ?? (isAgentCaller ? "propose" : "apply");
    if (isAgentCaller && effectiveMode === "apply") {
      // The current blueprint: a `set_metadata` with replace drops its pinned catalogVersion (a brick upgrade), and an
      // edit inside a workflow that holds a money node is a money change.
      const currentState = (await createDurableObjectBlueprintClient(c.env.BLUEPRINT_DO).getProject(project))?.state ?? null;
      const risk = classifyApplyRisk(
        parsedBody.data.ops.filter((op): op is Record<string, unknown> => typeof op === "object" && op !== null),
        {
          liveProduction: await projectHasLiveProduction(c.env, authz.orgId, project),
          currentCatalogVersion: currentState?.metadata?.catalogVersion ?? null,
          currentState,
        },
      );
      if (risk.risky) {
        await recordStudioAuditLog(c.env.STUDIO_DB, {
          orgId: authz.orgId,
          projectId: project,
          actorType: effectiveAuthor.type,
          actorId: effectiveAuthor.id,
          action: "project.ops",
          status: "refused",
          details: {
            code: "PROPOSAL_REQUIRED",
            reasons: risk.reasons,
            ...(effectiveAuthor.client ? { client: effectiveAuthor.client } : {}),
          },
        });
        return c.json(proposalRequiredError(project, risk.reasons), 403);
      }
    }
    const stub = getBlueprintStub(c.env, project);
    const payload: ApplyOpsInput = {
      project,
      orgId: authz.orgId,
      callerRole: authz.role,
      create: !authz.exists,
      ...(parsedBody.data.baseRevision !== undefined ? { baseRevision: parsedBody.data.baseRevision } : {}),
      author: effectiveAuthor,
      ...(parsedBody.data.summary !== undefined ? { summary: parsedBody.data.summary } : {}),
      ...(parsedBody.data.mode !== undefined || isAgentCaller ? { mode: effectiveMode } : {}),
      ...(parsedBody.data.proposalId !== undefined ? { proposalId: parsedBody.data.proposalId } : {}),
      ops: parsedBody.data.ops,
      // AD-9: a proposal's stored risk counts a live production deployment, as the AD-V8 gate does.
      ...(effectiveMode === "propose" && ((await liveProductionForDescription(c.env, authz.orgId, project)) ?? true) ? { liveProduction: true } : {}),
    };

    const response = await stub.fetch("http://blueprint-do/ops", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-studio-caller-role": authz.role,
      },
      body: JSON.stringify(payload),
    });

    const resultBody = (await response.json()) as Record<string, unknown>;
    // The change is made: a log write that fails does not make the answer an error (recorded-after.ts).
    const afterEdit = [
      async () => {
        // A secret sealed create-only (story 10.4) resolves its app's pending connection requests when it is bound.
        const boundRefs = parsedBody.data.ops.flatMap((op) => {
          const o = op as { type?: unknown; ref?: unknown };
          return o.type === "bind_secret_ref" && typeof o.ref === "string" ? [o.ref] : [];
        });
        if (boundRefs.length === 0) return;
        const apps = await c.env.STUDIO_DB.prepare(
          `SELECT DISTINCT app_or_brick FROM studio_secret_vault WHERE project_id = ? AND ref IN (${boundRefs.map(() => "?").join(", ")})`,
        )
          .bind(project, ...boundRefs)
          .all<{ app_or_brick: string }>();
        await resolveConnectionRequests(
          c.env.STUDIO_DB,
          project,
          (apps.results ?? []).map((r) => r.app_or_brick),
          new Date().toISOString(),
        );
      },
      () =>
        recordStudioOnboardingEvent(c.env.STUDIO_DB, {
          orgId: authz.orgId,
          projectId: project,
          actorId: effectiveAuthor.id,
          step: "first_blueprint_edit",
          metadata: {
            revision: (resultBody.revision as number | undefined) ?? null,
            opCount: parsedBody.data.ops.length,
          },
          onlyOncePerProject: true,
        }),
    ];
    const recorded = await recordedAfter(...(response.status === 200 && effectiveMode !== "propose" ? afterEdit : []), () =>
      recordStudioAuditLog(c.env.STUDIO_DB, {
        orgId: authz.orgId,
        projectId: project,
        actorType: effectiveAuthor.type,
        actorId: effectiveAuthor.id,
        action: effectiveMode === "propose" ? "project.proposal.create" : "project.ops",
        status: changeAuditStatus(response.status),
        details: {
          httpStatus: response.status,
          revision: (resultBody.revision as number | undefined) ?? null,
          ...(resultBody.proposalId ? { proposalId: resultBody.proposalId as string } : {}),
          ...(effectiveAuthor.client ? { client: effectiveAuthor.client } : {}),
        },
      }),
    );
    return c.json({ ...resultBody, ...recorded }, response.status as 200 | 403 | 409 | 422);
  });

  // Story 6.13: import your own API. Both routes run the same import service (integration-import.ts) as the MCP
  // import_api tool: preview shows the report; proposal creates a pending proposal with the human-only set_integration op,
  // which a human session accepts with the existing accept route (an MCP token is refused there).
  // Two body forms: JSON (`application/json`, at most 64 KiB) for a spec URL; or the uploaded spec itself as the raw body
  // (any other content type) with the rest in the query (app, filename, baseUrl, operations=a,b, expectedSpecHash,
  // summary), so the 2 MiB spec cap is counted on the spec's own bytes while they stream.
  const ImportApiBodySchema = z.strictObject({
    app: z.string().min(1).max(64),
    source: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("url"), url: z.string().min(1).max(2048) }),
      z.strictObject({ kind: z.literal("upload"), filename: z.string().max(200).optional(), text: z.string().min(1) }),
    ]),
    baseUrl: z.string().min(1).max(2048).optional(),
    operations: z.array(z.string().min(1).max(64)).max(200).optional(),
    expectedSpecHash: z.string().max(80).optional(),
    summary: z.string().max(240).optional(),
  });
  const importError = (code: string, message: string, extra: Record<string, unknown> = {}) => ({ error: { code, message, ...extra } });
  const handleIntegrationImport = async (c: Context<{ Bindings: StudioApiEnv }>, kind: "preview" | "proposal") => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) return c.json({ error: resolved.error }, 401);
    const project = c.req.param("project") ?? "";
    if (!PROJECT_SLUG_PATTERN.test(project)) return c.json(importError("INVALID_PROJECT_SLUG", `Invalid project slug "${project}"`), 400);
    const authz = await authorizeProjectAccess(c.env.STUDIO_DB, resolved.caller, project, kind === "preview" ? "mutate" : "create", c.req.header("x-org-id"));
    if (!authz.ok) return c.json({ error: authz.error }, authz.status);
    const action = kind === "preview" ? "project.integration.import.preview" : "project.integration.import.propose";
    const effectiveAuthor = resolveEffectiveAuthor(resolved.caller);
    const audit = (status: string, details: Record<string, unknown>) =>
      recordStudioAuditLog(c.env.STUDIO_DB, {
        orgId: authz.orgId,
        projectId: project,
        actorType: effectiveAuthor.type,
        actorId: effectiveAuthor.id,
        action,
        status,
        details: { ...details, ...(effectiveAuthor.client ? { client: effectiveAuthor.client } : {}) },
      });

    // The body is read with a cap while it streams, before it is parsed.
    const isJson = (c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json");
    const text = await readCappedText(c.req.raw, isJson ? IMPORT_JSON_MAX_BYTES : IMPORT_SPEC_MAX_BYTES);
    if (text === null) {
      await audit("refused", { code: isJson ? "IMPORT_REQUEST_TOO_LARGE" : "IMPORT_SPEC_TOO_LARGE" });
      return isJson
        ? c.json(
            importError(
              "IMPORT_REQUEST_TOO_LARGE",
              `the JSON request is larger than ${IMPORT_JSON_MAX_BYTES} bytes (64 KiB); send an uploaded spec as the raw body`,
            ),
            413,
          )
        : c.json(importError("IMPORT_SPEC_TOO_LARGE", `the spec is larger than ${IMPORT_SPEC_MAX_BYTES} bytes (2 MiB)`), 413);
    }
    let raw: unknown;
    if (isJson) {
      try {
        raw = JSON.parse(text);
      } catch {
        return c.json(importError("INVALID_JSON", "Request body must be valid JSON"), 422);
      }
      if ((raw as { source?: { kind?: unknown } } | null)?.source?.kind === "upload")
        return c.json(importError("VALIDATION_FAILED", "send an uploaded spec as the raw request body, not inside JSON"), 422);
    } else {
      const q = (name: string) => c.req.query(name);
      const operations = q("operations");
      raw = {
        app: q("app") ?? "",
        source: { kind: "upload", text, ...(q("filename") ? { filename: q("filename") } : {}) },
        ...(q("baseUrl") ? { baseUrl: q("baseUrl") } : {}),
        ...(operations ? { operations: operations.split(",").filter(Boolean) } : {}),
        ...(q("expectedSpecHash") ? { expectedSpecHash: q("expectedSpecHash") } : {}),
        ...(q("summary") ? { summary: q("summary") } : {}),
      };
    }
    const parsed = ImportApiBodySchema.safeParse(raw);
    if (!parsed.success)
      return c.json(
        importError("VALIDATION_FAILED", 'Provide { app, source: { kind: "url", url } | { kind: "upload", text, filename? }, baseUrl?, operations? }', {
          issues: parsed.error.issues.map((issue) => ({ path: issue.path.join(".") || "body", message: issue.message })),
        }),
        422,
      );
    const body = parsed.data;
    const current = await createDurableObjectBlueprintClient(c.env.BLUEPRINT_DO).getProject(project);
    const request: ImportRequest = {
      app: body.app,
      source:
        body.source.kind === "url"
          ? { kind: "url", url: body.source.url }
          : { kind: "upload", text: body.source.text, ...(body.source.filename ? { filename: body.source.filename } : {}) },
      ...(body.baseUrl !== undefined ? { baseUrl: body.baseUrl } : {}),
      ...(body.operations !== undefined ? { operations: body.operations } : {}),
    };
    const ctx = {
      catalog,
      projectApps: Object.keys(current?.state.integrations ?? {}),
      ...(appOptions.integrationImport ? { fetchDeps: appOptions.integrationImport } : {}),
    };
    // The audit log is append-only: the URL is recorded as origin and path only (no userinfo, query names only).
    const sourceDetail = body.source.kind === "url" ? { source: "url", url: auditSpecUrl(body.source.url) } : { source: "upload" };
    try {
      if (kind === "preview") {
        const preview: ImportPreview = await previewIntegrationImport(request, ctx);
        await audit("succeeded", { app: body.app, specHash: preview.specHash, ...sourceDetail, selected: preview.selection.length });
        return c.json({ project, preview }, 200);
      }
      const built = await buildIntegrationImportOp(
        { ...request, ...(body.expectedSpecHash !== undefined ? { expectedSpecHash: body.expectedSpecHash } : {}) },
        ctx,
      );
      const payload: ApplyOpsInput = {
        project,
        orgId: authz.orgId,
        callerRole: authz.role,
        create: !authz.exists,
        ...(current ? { baseRevision: current.revision } : {}),
        author: effectiveAuthor,
        summary: body.summary ?? `Import API ${body.app} (${built.preview.selection.length} operation(s))`,
        ops: [built.op],
        mode: "propose",
        ...(((await liveProductionForDescription(c.env, authz.orgId, project)) ?? true) ? { liveProduction: true } : {}),
      };
      const response = await getBlueprintStub(c.env, project).fetch("http://blueprint-do/proposals", {
        method: "POST",
        headers: { "content-type": "application/json", "x-studio-caller-role": authz.role },
        body: JSON.stringify(payload),
      });
      const resultBody = (await response.json()) as Record<string, unknown>;
      const recorded = await recordedAfter(() =>
        audit(response.status === 200 ? "succeeded" : "validation_failed", {
          app: body.app,
          specHash: built.preview.specHash,
          ...sourceDetail,
          httpStatus: response.status,
          proposalId: (resultBody.proposalId as string | undefined) ?? null,
        }),
      );
      if (response.status !== 200) return c.json(resultBody, response.status as 409 | 422);
      return c.json(
        {
          project,
          proposalId: resultBody.proposalId,
          status: resultBody.status ?? "pending",
          revision: resultBody.revision,
          proposal: resultBody.proposal,
          preview: built.preview,
          ...recorded,
        },
        200,
      );
    } catch (error) {
      if (error instanceof IntegrationImportError) {
        await audit("refused", { app: body.app, code: error.code, ...sourceDetail });
        return c.json(importError(error.code, error.message, error.details ?? {}), error.status);
      }
      throw error;
    }
  };
  router.post("/api/projects/:project/integrations/import/preview", (c) => handleIntegrationImport(c, "preview"));
  router.post("/api/projects/:project/integrations/import/proposal", (c) => handleIntegrationImport(c, "proposal"));

  router.get("/api/projects/:project/proposals", async (c) => {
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

    const status = c.req.query("status");
    const proposalId = c.req.query("proposalId");
    const stub = getBlueprintStub(c.env, project);
    const targetUrl = new URL("http://blueprint-do/proposals");
    targetUrl.searchParams.set("project", project);
    if (status) {
      targetUrl.searchParams.set("status", status);
    }
    if (proposalId) {
      targetUrl.searchParams.set("proposalId", proposalId);
    }
    // Story 8.2: an old proposal is described (and backfilled) with the real live-production answer when it is known.
    const live = await liveProductionForDescription(c.env, authz.orgId, project);
    if (live !== null) targetUrl.searchParams.set("liveProduction", live ? "1" : "0");

    const response = await stub.fetch(targetUrl.toString(), { method: "GET" });
    const body = (await response.json()) as Record<string, unknown>;
    return c.json(body, response.status as 200 | 400 | 404);
  });

  router.post("/api/projects/:project/proposals", async (c) => {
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
        action: "project.proposal.create",
        status: "forbidden",
        details: { code: authz.error.code, role: authz.role },
      });
      return c.json({ error: authz.error }, authz.status);
    }

    let rawJson: unknown;
    try {
      rawJson = await c.req.json();
    } catch {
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

    const parsedBody = ApplyOpsBodySchema.safeParse(rawJson);
    if (!parsedBody.success) {
      return c.json(
        {
          error: {
            code: "VALIDATION_FAILED",
            issues: parsedBody.error.issues.map((issue) => ({
              code: "INVALID_REQUEST",
              path: issue.path.join(".") || "body",
              message: issue.message,
              suggestedFix: "Provide { baseRevision?: number, summary?: string, ops: [...] }",
            })),
          },
        },
        422,
      );
    }

    const effectiveAuthor = resolveEffectiveAuthor(resolved.caller);
    const stub = getBlueprintStub(c.env, project);
    const payload: ApplyOpsInput = {
      project,
      orgId: authz.orgId,
      callerRole: authz.role,
      create: !authz.exists,
      ...(parsedBody.data.baseRevision !== undefined ? { baseRevision: parsedBody.data.baseRevision } : {}),
      author: effectiveAuthor,
      ...(parsedBody.data.summary !== undefined ? { summary: parsedBody.data.summary } : {}),
      ...(parsedBody.data.proposalId !== undefined ? { proposalId: parsedBody.data.proposalId } : {}),
      ops: parsedBody.data.ops,
      mode: "propose",
      // AD-9: a proposal's stored risk counts a live production deployment, as the AD-V8 gate does.
      ...(((await liveProductionForDescription(c.env, authz.orgId, project)) ?? true) ? { liveProduction: true } : {}),
    };

    const response = await stub.fetch("http://blueprint-do/proposals", {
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
        action: "project.proposal.create",
        status: changeAuditStatus(response.status),
        details: {
          httpStatus: response.status,
          proposalId: (resultBody.proposalId as string | undefined) ?? null,
          baseRevision: (resultBody.revision as number | undefined) ?? null,
          ...(effectiveAuthor.client ? { client: effectiveAuthor.client } : {}),
        },
      }),
    );
    return c.json({ ...resultBody, ...recorded }, response.status as 200 | 403 | 409 | 422);
  });

  router.post("/api/projects/:project/proposals/:proposalId/accept", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project");
    const proposalId = c.req.param("proposalId");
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

    // AD-V8: accepting is a human reviewer's action; an MCP token is refused whatever its scopes.
    const notReviewer = sessionReviewerRefusal(resolved.caller);
    if (notReviewer && resolved.caller.kind === "mcp_token") {
      await recordStudioAuditLog(c.env.STUDIO_DB, {
        orgId: resolved.caller.orgId,
        projectId: project,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "project.proposal.accept",
        status: "forbidden",
        details: { code: notReviewer.error.code, proposalId },
      });
      return c.json(notReviewer, 403);
    }

    const authz = await authorizeProjectAccess(c.env.STUDIO_DB, resolved.caller, project, "mutate", c.req.header("x-org-id"));
    if (!authz.ok) {
      await recordStudioAuditLog(c.env.STUDIO_DB, {
        orgId: authz.orgId,
        projectId: project,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "project.proposal.accept",
        status: "forbidden",
        details: { code: authz.error.code, role: authz.role, proposalId },
      });
      return c.json({ error: authz.error }, authz.status);
    }
    const fromPhone = await phoneAcceptRefusal({
      db: c.env.STUDIO_DB,
      request: c.req.raw,
      orgId: authz.orgId,
      project,
      actor: resolved.caller.author,
      blueprint: getBlueprintStub(c.env, project),
      proposalId,
    });
    if (fromPhone) return c.json(fromPhone, 403);

    let rawJson: unknown = {};
    try {
      const text = await c.req.text();
      rawJson = text.trim() ? JSON.parse(text) : {};
    } catch {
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

    const parsedBody = AcceptProposalBodySchema.safeParse(rawJson);
    if (!parsedBody.success) {
      return c.json(
        {
          error: {
            code: "VALIDATION_FAILED",
            issues: parsedBody.error.issues.map((issue) => ({
              code: "INVALID_REQUEST",
              path: issue.path.join(".") || "body",
              message: issue.message,
              suggestedFix: "Provide { opIds?: string[], author?: { type, id } }",
            })),
          },
        },
        422,
      );
    }

    const effectiveReviewer = resolveEffectiveAuthor(resolved.caller);
    const stub = getBlueprintStub(c.env, project);
    const payload: AcceptProposalInput = {
      project,
      orgId: authz.orgId,
      callerRole: authz.role,
      proposalId,
      ...(parsedBody.data.opIds !== undefined ? { opIds: parsedBody.data.opIds } : {}),
      reviewer: effectiveReviewer,
    };

    const response = await stub.fetch("http://blueprint-do/proposals/accept", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-studio-caller-role": authz.role,
      },
      body: JSON.stringify(payload),
    });

    const resultBody = (await response.json()) as Record<string, unknown>;
    const proposalObj = resultBody.proposal as ProposalRecord | undefined;
    const recorded = await recordedAfter(() =>
      recordStudioAuditLog(c.env.STUDIO_DB, {
        orgId: authz.orgId,
        projectId: project,
        actorType: effectiveReviewer.type,
        actorId: effectiveReviewer.id,
        action: proposalObj?.status === "partially_accepted" ? "project.proposal.partially_accept" : "project.proposal.accept",
        status: changeAuditStatus(response.status),
        details: {
          httpStatus: response.status,
          proposalId,
          revision: (resultBody.revision as number | undefined) ?? null,
          proposalStatus: proposalObj?.status ?? null,
          acceptedOpIds: proposalObj?.acceptedOpIds ?? null,
          ...(effectiveReviewer.client ? { client: effectiveReviewer.client } : {}),
        },
      }),
    );
    return c.json({ ...resultBody, ...recorded }, response.status as 200 | 403 | 404 | 409 | 422);
  });

  router.post("/api/projects/:project/proposals/:proposalId/reject", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project");
    const proposalId = c.req.param("proposalId");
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

    // AD-V8: rejecting is a human reviewer's action; an MCP token is refused whatever its scopes.
    const notReviewer = sessionReviewerRefusal(resolved.caller);
    if (notReviewer && resolved.caller.kind === "mcp_token") {
      await recordStudioAuditLog(c.env.STUDIO_DB, {
        orgId: resolved.caller.orgId,
        projectId: project,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "project.proposal.reject",
        status: "forbidden",
        details: { code: notReviewer.error.code, proposalId },
      });
      return c.json(notReviewer, 403);
    }

    const authz = await authorizeProjectAccess(c.env.STUDIO_DB, resolved.caller, project, "mutate", c.req.header("x-org-id"));
    if (!authz.ok) {
      await recordStudioAuditLog(c.env.STUDIO_DB, {
        orgId: authz.orgId,
        projectId: project,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "project.proposal.reject",
        status: "forbidden",
        details: { code: authz.error.code, role: authz.role, proposalId },
      });
      return c.json({ error: authz.error }, authz.status);
    }

    let rawJson: unknown = {};
    try {
      const text = await c.req.text();
      rawJson = text.trim() ? JSON.parse(text) : {};
    } catch {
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

    const parsedBody = RejectProposalBodySchema.safeParse(rawJson);
    if (!parsedBody.success) {
      return c.json(
        {
          error: {
            code: "VALIDATION_FAILED",
            issues: parsedBody.error.issues.map((issue) => ({
              code: "INVALID_REQUEST",
              path: issue.path.join(".") || "body",
              message: issue.message,
              suggestedFix: "Provide { reason?: string, author?: { type, id } }",
            })),
          },
        },
        422,
      );
    }

    const effectiveReviewer = resolveEffectiveAuthor(resolved.caller);
    const stub = getBlueprintStub(c.env, project);
    const payload: RejectProposalInput = {
      project,
      orgId: authz.orgId,
      callerRole: authz.role,
      proposalId,
      ...(parsedBody.data.reason !== undefined ? { reason: parsedBody.data.reason } : {}),
      reviewer: effectiveReviewer,
    };

    const response = await stub.fetch("http://blueprint-do/proposals/reject", {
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
        actorType: effectiveReviewer.type,
        actorId: effectiveReviewer.id,
        action: "project.proposal.reject",
        status: response.status === 200 ? "succeeded" : "conflict",
        details: {
          httpStatus: response.status,
          proposalId,
          reason: parsedBody.data.reason ?? null,
          ...(effectiveReviewer.client ? { client: effectiveReviewer.client } : {}),
        },
      }),
    );
    return c.json({ ...resultBody, ...recorded }, response.status as 200 | 403 | 404 | 409 | 422);
  });

  return router;
}
