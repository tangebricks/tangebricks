// Issue #218: a project's activity feed, moved from index.ts.
import { Hono } from "hono";
import { PROJECT_SLUG_PATTERN } from "@tangebricks/blueprint";
import type { ProposalRecord, ProposalStatus } from "@tangebricks/blueprint";
import { queryRunHistory } from "@tangebricks/telemetry";
import { seesPrivateDetails, withoutPrivateDetails } from "../audit-details.ts";
import { authorizeProjectAccess, resolveStudioCaller } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import type { RevisionHistoryPayload, StudioApiEnv } from "../blueprint-do.ts";
import { getBlueprintStub } from "../blueprint-stub.ts";
import { DEPLOYMENT_OF_PROJECT_ORG } from "../project-org.ts";

export interface ActivityFeedEventPayload {
  id: string;
  type: "revision" | "proposal" | "build" | "deploy" | "connection" | "run";
  action: string;
  project: string;
  revision?: number | null;
  proposalId?: string;
  proposalStatus?: ProposalStatus;
  runId?: string;
  workflowId?: string;
  timestamp: string;
  actor: {
    type: "human" | "agent";
    id: string;
    displayId: string;
    client?: string;
    onBehalfOf?: string;
  };
  summary: string;
  details: Record<string, unknown>;
}

export interface ActivityFeedPayload {
  project: string;
  events: ActivityFeedEventPayload[];
  total: number;
  filters: {
    author: string;
    type: string;
    window: string;
  };
}

export function createActivityRoutes() {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  router.get("/api/projects/:project/activity", async (c) => {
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

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const authz = await authorizeProjectAccess(db, resolved.caller, project, "read", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const authorFilter = (c.req.query("author") ?? "all").trim();
    const typeFilter = (c.req.query("type") ?? "all").trim().toLowerCase();
    const windowFilter = (c.req.query("window") ?? c.req.query("since") ?? "all").trim();
    const limitRaw = c.req.query("limit");
    const limit = limitRaw !== undefined && Number.isFinite(Number(limitRaw)) ? Math.max(1, Math.min(500, Math.floor(Number(limitRaw)))) : 100;

    const normalizeIso = (raw: string | null | undefined): string => {
      if (!raw) return new Date(0).toISOString();
      const trimmed = raw.trim();
      if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed)) {
        return `${trimmed.replace(" ", "T")}Z`;
      }
      const parsed = Date.parse(trimmed);
      return Number.isFinite(parsed) ? new Date(parsed).toISOString() : trimmed;
    };

    const privateDetails = seesPrivateDetails(resolved.caller, authz.role);
    const tokenClientsById = new Map<string, string>();
    try {
      const tokenRows = await db
        .prepare("SELECT id, client_name FROM studio_mcp_tokens WHERE org_id = ?")
        .bind(authz.orgId)
        .all<{ id: string; client_name: string }>();
      for (const r of tokenRows.results ?? []) {
        tokenClientsById.set(r.id, r.client_name);
        tokenClientsById.set(`agent:${r.id}`, r.client_name);
      }
    } catch {
      // Ignore if table not populated
    }

    const formatActivityActor = (input: { type: "human" | "agent"; id: string; client?: string; onBehalfOf?: string }) => {
      const rawId = input.id.trim();
      const isAgent = input.type === "agent" || rawId.startsWith("agent:") || rawId.startsWith("mcp_") || tokenClientsById.has(rawId);
      const effectiveType: "human" | "agent" = isAgent ? "agent" : "human";
      const displayId =
        effectiveType === "agent" ? (rawId.startsWith("agent:") ? rawId : `agent:${rawId}`) : rawId.startsWith("user:") ? rawId : `user:${rawId}`;
      const client =
        input.client ?? tokenClientsById.get(rawId) ?? (effectiveType === "agent" && rawId.startsWith("agent:") ? rawId.slice("agent:".length) : undefined);
      // The author filter below compares with this too, so it finds nothing that is not shown.
      const inferredClient = privateDetails ? client : withoutPrivateDetails(client);
      return {
        type: effectiveType,
        id: rawId,
        displayId,
        ...(inferredClient ? { client: inferredClient } : {}),
        ...(input.onBehalfOf ? { onBehalfOf: input.onBehalfOf } : {}),
      };
    };

    interface ActivityFeedEvent {
      id: string;
      type: "revision" | "proposal" | "build" | "deploy" | "connection" | "run";
      action: string;
      project: string;
      revision?: number | null;
      proposalId?: string;
      proposalStatus?: ProposalStatus;
      runId?: string;
      workflowId?: string;
      timestamp: string;
      actor: {
        type: "human" | "agent";
        id: string;
        displayId: string;
        client?: string;
        onBehalfOf?: string;
      };
      summary: string;
      details: Record<string, unknown>;
    }

    const events: ActivityFeedEvent[] = [];
    const stub = getBlueprintStub(c.env, project);

    // 1. Committed Revisions
    const revRes = await stub.fetch(`http://blueprint-do/revisions?project=${encodeURIComponent(project)}&limit=200`, { method: "GET" });
    if (revRes.ok) {
      const revData = (await revRes.json()) as RevisionHistoryPayload;
      for (const rev of revData.revisions ?? []) {
        const actor = formatActivityActor(rev.author);
        events.push({
          id: `rev_${rev.revision}`,
          type: "revision",
          action: rev.summary.startsWith("Revert to r")
            ? "revision.reverted"
            : rev.summary.startsWith("Accept proposal ")
              ? "revision.proposal_merged"
              : "revision.committed",
          project,
          revision: rev.revision,
          timestamp: normalizeIso(rev.createdAt),
          actor,
          summary: `r${rev.revision}: ${rev.summary}`,
          details: {
            revision: rev.revision,
            parentRevision: rev.parentRevision,
            opCount: rev.opCount,
            semanticHash: rev.semanticHash,
          },
        });
      }
    }

    // 2. Proposals (created + reviewed)
    const propRes = await stub.fetch(`http://blueprint-do/proposals?project=${encodeURIComponent(project)}`, { method: "GET" });
    if (propRes.ok) {
      const propData = (await propRes.json()) as {
        proposals?: ProposalRecord[];
      };
      for (const prop of propData.proposals ?? []) {
        const createdActor = formatActivityActor(prop.actor);
        events.push({
          id: `prop_created_${prop.proposalId}`,
          type: "proposal",
          action: "proposal.created",
          project,
          revision: prop.baseRev,
          proposalId: prop.proposalId,
          proposalStatus: prop.status,
          timestamp: normalizeIso(prop.createdAt),
          actor: createdActor,
          summary: `Proposed (${prop.ops.length} op${prop.ops.length === 1 ? "" : "s"} on r${prop.baseRev}): ${prop.summary}`,
          details: {
            proposalId: prop.proposalId,
            baseRev: prop.baseRev,
            opCount: prop.ops.length,
            status: prop.status,
          },
        });

        if (prop.status !== "pending" && prop.reviewedAt) {
          const reviewedActor = formatActivityActor(prop.reviewedBy ?? { type: "human", id: "user:reviewer" });
          events.push({
            id: `prop_reviewed_${prop.proposalId}`,
            type: "proposal",
            action: `proposal.${prop.status}`,
            project,
            revision: prop.acceptedRev ?? prop.baseRev,
            proposalId: prop.proposalId,
            proposalStatus: prop.status,
            timestamp: normalizeIso(prop.reviewedAt),
            actor: reviewedActor,
            summary:
              prop.status === "accepted"
                ? `Accepted proposal ${prop.proposalId} -> r${prop.acceptedRev ?? prop.baseRev}`
                : prop.status === "partially_accepted"
                  ? `Partially accepted proposal ${prop.proposalId} (${prop.acceptedOpIds?.length ?? 0}/${prop.ops.length} ops) -> r${prop.acceptedRev ?? prop.baseRev}`
                  : `Rejected proposal ${prop.proposalId}${prop.rejectionReason ? `: ${prop.rejectionReason}` : ""}`,
            details: {
              proposalId: prop.proposalId,
              baseRev: prop.baseRev,
              status: prop.status,
              acceptedRev: prop.acceptedRev ?? null,
              acceptedOpIds: prop.acceptedOpIds ?? null,
              rejectionReason: prop.rejectionReason ?? null,
            },
          });
        }
      }
    }

    // 3. Audit Log Events (Builds, Connections/Secrets, Deploys, Workflow Runs)
    const auditRows = await db
      .prepare(
        `SELECT id, actor_type, actor_id, action, status, details_json, created_at
         FROM studio_audit_log
         WHERE project_id = ? AND org_id = ?
         ORDER BY created_at DESC
         LIMIT 300`,
      )
      .bind(project, authz.orgId)
      .all<{
        id: string;
        actor_type: string;
        actor_id: string;
        action: string;
        status: string;
        details_json: string | null;
        created_at: string;
      }>();

    const runActorByRunId = new Map<string, ReturnType<typeof formatActivityActor>>();
    const seenBuildRevisions = new Set<number>();
    const seenDeployIds = new Set<string>();

    for (const row of auditRows.results ?? []) {
      let details: Record<string, unknown> = {};
      if (row.details_json) {
        try {
          details = JSON.parse(row.details_json) as Record<string, unknown>;
        } catch {
          details = {};
        }
      }
      if (!privateDetails) details = withoutPrivateDetails(details);
      const actor = formatActivityActor({
        type: row.actor_type === "agent" ? "agent" : "human",
        id: row.actor_id,
        ...(typeof details.client === "string" ? { client: details.client } : {}),
      });

      if (row.action === "workflow.run" && typeof details.runId === "string") {
        runActorByRunId.set(details.runId, actor);
      }

      if (row.action === "project.build" && row.status === "succeeded") {
        const revNum = typeof details.revision === "number" ? details.revision : null;
        if (revNum !== null) {
          seenBuildRevisions.add(revNum);
        }
        events.push({
          id: `build_${row.id}`,
          type: "build",
          action: "build.succeeded",
          project,
          revision: revNum,
          timestamp: normalizeIso(row.created_at),
          actor,
          summary: `Built project${revNum !== null ? ` at r${revNum}` : ""} (${String(details.buildHash ?? "").slice(0, 12)})`,
          details,
        });
      } else if (row.action.startsWith("secret.") || row.action.startsWith("connection.") || row.action.startsWith("token.")) {
        const refLabel = typeof details.ref === "string" ? details.ref : typeof details.tokenRef === "string" ? details.tokenRef : "";
        events.push({
          id: `conn_${row.id}`,
          type: "connection",
          action: row.action,
          project,
          timestamp: normalizeIso(row.created_at),
          actor,
          summary: `${row.action}${refLabel ? ` (${refLabel})` : ""} [${row.status}]`,
          details: { ...details, status: row.status },
        });
      } else if (
        // Story 8.14: not `mcp.deploy_apply`. That is the MCP call's own line (no environment, no deploy id): Studio's /mcp
        // runs deploy_apply through the deploy route, which records the deploy itself, so it showed in History as a
        // phantom "deploy to preview" (Failed while the call waited for approval).
        row.action === "deploy.apply" ||
        row.action === "deploy.rollback" ||
        row.action === "environment.deploy" ||
        row.action === "environment.promote" ||
        row.action === "environment.rollback"
      ) {
        const deployId = typeof details.deployId === "string" ? details.deployId : row.id;
        seenDeployIds.add(deployId);
        const envName = typeof details.env === "string" ? details.env : typeof details.envName === "string" ? details.envName : "preview";
        const revNum = typeof details.revision === "number" ? details.revision : null;
        events.push({
          id: `deploy_${deployId}`,
          type: "deploy",
          action: row.action,
          project,
          revision: revNum,
          timestamp: normalizeIso(row.created_at),
          actor,
          summary: `Deployed${revNum !== null ? ` r${revNum}` : ""} to ${envName} [${row.status}]`,
          details: { ...details, status: row.status },
        });
      }
    }

    // 4. Fallback Builds from studio_builds (e.g. if built via MCP tool or direct table insert)
    const buildRows = await db
      .prepare(
        `SELECT revision, build_hash, semantic_hash, file_count, byte_count, created_at
         FROM studio_builds
         WHERE project_id = ?
         ORDER BY revision DESC
         LIMIT 50`,
      )
      .bind(project)
      .all<{
        revision: number;
        build_hash: string;
        semantic_hash: string;
        file_count: number;
        byte_count: number;
        created_at: string;
      }>();
    for (const b of buildRows.results ?? []) {
      const revNum = Number(b.revision);
      if (seenBuildRevisions.has(revNum)) continue;
      events.push({
        id: `build_r${revNum}`,
        type: "build",
        action: "build.succeeded",
        project,
        revision: revNum,
        timestamp: normalizeIso(b.created_at),
        actor: formatActivityActor({ type: "human", id: "user:builder" }),
        summary: `Built project at r${revNum} (${b.build_hash.slice(0, 12)})`,
        details: {
          revision: revNum,
          buildHash: b.build_hash,
          semanticHash: b.semantic_hash,
          files: Number(b.file_count),
          bytes: Number(b.byte_count),
        },
      });
    }

    // 5. Deployments from deployments table
    const deployRows = await db
      .prepare(
        `SELECT deploy_id, env_name, revision, build_hash, action, status, worker_url, actor_id, created_at
         FROM deployments
         WHERE project_id = ? AND ${DEPLOYMENT_OF_PROJECT_ORG}
         ORDER BY created_at DESC
         LIMIT 100`,
      )
      .bind(project)
      .all<{
        deploy_id: string;
        env_name: string;
        revision: number;
        build_hash: string;
        action: string;
        status: string;
        worker_url: string;
        actor_id: string;
        created_at: string;
      }>();
    for (const d of deployRows.results ?? []) {
      if (seenDeployIds.has(d.deploy_id)) continue;
      const actor = formatActivityActor({
        type: d.actor_id.startsWith("agent:") || d.actor_id.startsWith("mcp_") || tokenClientsById.has(d.actor_id) ? "agent" : "human",
        id: d.actor_id,
      });
      events.push({
        id: `deploy_${d.deploy_id}`,
        type: "deploy",
        action: `deploy.${d.action}`,
        project,
        revision: Number(d.revision),
        timestamp: normalizeIso(d.created_at),
        actor,
        summary: `Deployed r${d.revision} to ${d.env_name} (${d.action}) [${d.status}]`,
        details: {
          deployId: d.deploy_id,
          env: d.env_name,
          revision: Number(d.revision),
          buildHash: d.build_hash,
          action: d.action,
          status: d.status,
          workerUrl: d.worker_url,
        },
      });
    }

    // 6. Workflow Runs from telemetry store: this project's runs only (story 1.4)
    const runPage = await queryRunHistory(db, { projectId: project }, { limit: 100 });
    for (const r of runPage.runs) {
      const actor =
        runActorByRunId.get(r.runId) ??
        formatActivityActor({
          type: r.triggerType === "agent" ? "agent" : "human",
          id: r.triggerType === "agent" ? "agent:mcp" : "user:runner",
        });
      events.push({
        id: `run_${r.runId}`,
        type: "run",
        action: `run.${r.status}`,
        project,
        revision: r.revision,
        runId: r.runId,
        workflowId: r.workflowId,
        timestamp: normalizeIso(r.startedAt),
        actor,
        summary: `Workflow run ${r.workflowId} (${r.runId}) [${r.status}]`,
        details: {
          runId: r.runId,
          workflowId: r.workflowId,
          revision: r.revision,
          status: r.status,
          triggerType: r.triggerType,
          durationMs: r.durationMs,
          failedNodeId: r.failedNodeId,
        },
      });
    }

    // Apply filters
    let sinceMs: number | null = null;
    if (windowFilter && windowFilter !== "all") {
      const now = Date.now();
      if (windowFilter === "1h") sinceMs = now - 60 * 60 * 1000;
      else if (windowFilter === "24h") sinceMs = now - 24 * 60 * 60 * 1000;
      else if (windowFilter === "7d") sinceMs = now - 7 * 24 * 60 * 60 * 1000;
      else if (windowFilter === "30d") sinceMs = now - 30 * 24 * 60 * 60 * 1000;
      else {
        const parsedSince = Date.parse(windowFilter);
        if (Number.isFinite(parsedSince)) sinceMs = parsedSince;
      }
    }

    const allowedTypes =
      typeFilter && typeFilter !== "all"
        ? new Set(
            typeFilter
              .split(",")
              .map((t) => t.trim())
              .filter(Boolean),
          )
        : null;

    const filtered = events.filter((ev) => {
      if (allowedTypes && !allowedTypes.has(ev.type)) {
        return false;
      }
      if (sinceMs !== null) {
        const tsMs = Date.parse(ev.timestamp);
        if (Number.isFinite(tsMs) && tsMs < sinceMs) {
          return false;
        }
      }
      if (authorFilter && authorFilter.toLowerCase() !== "all") {
        const lower = authorFilter.toLowerCase();
        if (lower === "humans" || lower === "human") {
          return ev.actor.type === "human";
        }
        if (lower === "agents" || lower === "agent") {
          return ev.actor.type === "agent";
        }
        const matchId =
          ev.actor.id.toLowerCase() === lower || ev.actor.displayId.toLowerCase() === lower || (ev.actor.client && ev.actor.client.toLowerCase() === lower);
        return Boolean(matchId);
      }
      return true;
    });

    filtered.sort((a, b) => {
      const ta = Date.parse(a.timestamp);
      const tb = Date.parse(b.timestamp);
      if (Number.isFinite(ta) && Number.isFinite(tb) && tb !== ta) {
        return tb - ta;
      }
      return b.timestamp.localeCompare(a.timestamp);
    });

    return c.json(
      {
        project,
        events: filtered.slice(0, limit),
        total: filtered.length,
        filters: {
          author: authorFilter,
          type: typeFilter,
          window: windowFilter,
        },
      },
      200,
    );
  });

  return router;
}
