// Issue #218: Studio's MCP endpoint, moved from index.ts.
import { Hono } from "hono";
import type { Catalog } from "@tangebricks/assembler";
import {
  ALL_TOOLS,
  ProjectOutOfScopeError,
  checkArguments,
  createDurableObjectBlueprintClient,
  pinBlueprintClient,
  revertToRevisionTool,
} from "@tangebricks/mcp-server";
import { failedCall, readRpcMessage, refusedCall } from "../mcp/json-rpc.ts";
import { studioMcpInitializeResult, studioMcpToolList } from "../mcp/connection.ts";
import { releaseApproval, requireApproval } from "../approvals.ts";
import { inboxTargetOf } from "../inbox-events.ts";
import { getBlueprintStub } from "../blueprint-stub.ts";
import { askBlueprint } from "../head-state.ts";
import { FIRST_WRITE_TOOLS } from "../project-claim.ts";
import { holdRevertTo, revertApprovalBinding } from "../approval-gate.ts";
import { projectHasLiveProduction } from "../live-production.ts";
import { recordedAfter } from "../recorded-after.ts";
import { OWNER_DELETED, isOwnerDeleted } from "../stored-data.ts";
import type { BlueprintAuthor, StudioRequestFn } from "@tangebricks/mcp-server";
import { authorizeProjectAccess, recordStudioAuditLog, resolveStudioCaller } from "../auth.ts";
import type { StudioMcpScope, StudioOrgRole } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { createOrgScopedBlueprintClient } from "../mcp/blueprint-client.ts";

export interface McpRoutesOptions {
  readonly catalog: Catalog;
  /** The whole Studio app: a tool's requests go through all of its middleware and routes, which this router does not hold. */
  readonly app: { fetch(request: Request, env: StudioApiEnv): Response | Promise<Response> };
}

const CALL_NOT_LOGGED = "Studio could not write this call to its activity log.";
const CHANGE_NOT_LOGGED = "The call worked, but Studio could not write it to its activity log. Don't make the same call again for that.";

/** Studio's MCP endpoint, at /mcp and /api/mcp. */
export function createMcpRoutes({ catalog, app }: McpRoutesOptions) {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  // Studio MCP endpoint (/mcp and /api/mcp) enforcing scoped MCP tokens, org isolation, RBAC, and audit log
  const handleStudioMcp = async (c: { req: { raw: Request }; env: StudioApiEnv }) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: resolved.error.message, data: resolved.error },
        }),
        {
          status: 401,
          headers: {
            "content-type": "application/json",
            "www-authenticate": 'Bearer realm="mcp"',
          },
        },
      );
    }

    let sent: unknown;
    try {
      sent = await c.req.raw.json();
      if (sent === null) throw new Error("null is no message");
    } catch {
      return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } }, { status: 400 });
    }
    // Story R55: a notification is accepted with 202 and no body; the MCP clients (Claude Code, the protocol SDK) send
    // notifications/initialized after initialize.
    const message = readRpcMessage(sent);
    if (!message.ok) return message.response;
    const { id, method, params } = message;

    if (method === "initialize") {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: studioMcpInitializeResult(resolved.caller),
      });
    }

    if (method === "ping") {
      return Response.json({ jsonrpc: "2.0", id, result: {} });
    }

    if (method === "tools/list") {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { tools: studioMcpToolList(resolved.caller) },
      });
    }

    if (method === "tools/call") {
      const caller = resolved.caller;
      const name = typeof params.name === "string" ? params.name : "";
      let rawArgs =
        typeof params.arguments === "object" && params.arguments !== null && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};
      // Story 0.15: an MCP token's tool project defaults to the token's project, so a call without `project` still
      // runs against (and is authorised for) that one project only.
      if (caller.kind === "mcp_token" && !("project" in rawArgs)) {
        rawArgs = { ...rawArgs, project: caller.projectId };
      }
      const targetProject: string | undefined =
        typeof rawArgs.project === "string" ? rawArgs.project : caller.kind === "mcp_token" ? caller.projectId : undefined;

      if (name === "get_history") {
        if (!targetProject) {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: "Invalid arguments: project is required" }],
              isError: true,
            },
          });
        }
        const authz = await authorizeProjectAccess(c.env.STUDIO_DB, caller, targetProject, "read");
        if (!authz.ok) {
          return Response.json(refusedCall(id, authz.error), { status: authz.status });
        }
        const stub = getBlueprintStub(c.env, targetProject);
        let history: { body: unknown };
        try {
          history = await askBlueprint(stub, targetProject, "/revisions");
        } catch (error) {
          const failed = await failedCall(id, error, {});
          return Response.json(failed.body, { status: failed.status });
        }
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(history.body) }],
          },
        });
      }
      const isRevertAlias = name === "apply_ops" && ("revertTo" in rawArgs || "targetRevision" in rawArgs) && !("ops" in rawArgs);
      const tool = isRevertAlias
        ? revertToRevisionTool
        : (ALL_TOOLS.find((t) => t.name === name) ?? (name === "revert_to_revision" ? revertToRevisionTool : undefined));

      if (!tool) {
        return Response.json({
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown tool: ${name}` },
        });
      }

      const origin = (() => {
        try {
          return new URL(c.req.raw.url).origin;
        } catch {
          return "https://studio.tangebricks.local";
        }
      })();
      const studioRequest: StudioRequestFn = async (path, init) => {
        const url = new URL(path, origin);
        const headers = new Headers(c.req.raw.headers);
        if (init?.headers) {
          const extra = new Headers(init.headers);
          extra.forEach((v, k) => headers.set(k, v));
        }
        // Story 0.15: the organization comes from the verified caller and the project, never from a client header.
        headers.delete("x-org-id");
        headers.delete("content-length");
        return app.fetch(
          new Request(url.toString(), {
            method: init?.method ?? "GET",
            headers,
            ...(init?.body !== undefined ? { body: init.body } : {}),
          }),
          c.env,
        );
      };

      const mode = tool.readOnly ? "read" : isRevertAlias || !FIRST_WRITE_TOOLS.has(name) ? "mutate" : "create";
      const requiredScope: StudioMcpScope = name === "deploy_apply" ? "deploy" : name === "request_connection" ? "connect" : "edit";

      if (targetProject === undefined && mode !== "read") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: "Invalid arguments: project is required" }],
            isError: true,
          },
        });
      }

      // Every call that names (or defaults to) a project is authorised for it. A session caller's read-only call with
      // no project reaches the catalog only: its blueprint client is pinned to no project.
      let authzOrgId: string | null = null;
      let authzRole: StudioOrgRole | null = null;
      let authzExists = true;
      if (targetProject !== undefined) {
        const authz = await authorizeProjectAccess(c.env.STUDIO_DB, caller, targetProject, mode, undefined, requiredScope);

        if (!authz.ok) {
          const logged = await recordedAfter(async () => {
            if (mode === "read") return;
            await recordStudioAuditLog(c.env.STUDIO_DB, {
              orgId: authz.orgId,
              projectId: targetProject,
              actorType: caller.author.type,
              actorId: caller.author.id,
              action: `mcp.${name}`,
              status: "forbidden",
              details: {
                code: authz.error.code,
                message: authz.error.message,
                role: authz.role,
              },
            });
          });
          return Response.json(refusedCall(id, { ...authz.error, ...logged }), { status: authz.status });
        }
        authzOrgId = authz.orgId;
        authzRole = authz.role;
        authzExists = authz.exists;
      }

      const effectiveArgs = isRevertAlias
        ? {
            project: rawArgs.project,
            targetRevision: rawArgs.revertTo ?? rawArgs.targetRevision,
            ...(rawArgs.baseRevision !== undefined ? { baseRevision: rawArgs.baseRevision } : {}),
            ...(rawArgs.approvalId !== undefined ? { approvalId: rawArgs.approvalId } : {}),
          }
        : rawArgs;

      const checked = checkArguments(tool, effectiveArgs);
      if (!checked.ok) {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: `Invalid arguments: ${checked.message}` }],
            isError: true,
          },
        });
      }

      let mcpRevertLease: { orgId: string; projectId: string; approvalId: string; consumedAt: string } | null = null;
      let approvedRevision: number | null = null;
      // AD-V8: an MCP token's revert (revert_to_revision or the apply_ops `revertTo` alias) needs a Studio approval.
      // The tool applies the revert through the blueprint client, so the gate runs here, keyed on the verified caller.
      if (tool === revertToRevisionTool && caller.kind === "mcp_token" && targetProject !== undefined && authzOrgId !== null) {
        const revertArgs = checked.value as unknown as { targetRevision: number; approvalId?: string };
        const revertBinding = await revertApprovalBinding(c.env, targetProject, revertArgs.targetRevision);
        approvedRevision = revertBinding.blueprintRev;
        const gate = await requireApproval(
          c.env.STUDIO_DB,
          caller,
          {
            orgId: authzOrgId,
            projectId: targetProject,
            action: "revert",
            target: String(revertArgs.targetRevision),
            ...revertBinding,
          },
          revertArgs.approvalId,
          { inbox: inboxTargetOf(c) },
        );
        if (gate.ok && gate.approvalId && gate.consumedAt) {
          mcpRevertLease = { orgId: authzOrgId, projectId: targetProject, approvalId: gate.approvalId, consumedAt: gate.consumedAt };
        }
        if (!gate.ok) {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ ...gate.body, project: targetProject }) }],
              isError: true,
            },
          });
        }
      }

      const blueprintClient = pinBlueprintClient(
        authzOrgId !== null && authzRole !== null
          ? createOrgScopedBlueprintClient(c.env, authzOrgId, authzRole, !authzExists)
          : createDurableObjectBlueprintClient(c.env.BLUEPRINT_DO),
        targetProject ?? null,
      );
      // The author is the verified caller only: the session user, or the MCP token on behalf of its user. Request
      // headers (`x-mcp-client-*`) and the body cannot set it.
      const author: BlueprintAuthor = {
        type: caller.author.type,
        id: caller.author.id,
        ...(caller.author.client ? { client: caller.author.client } : {}),
        ...(caller.author.onBehalfOf ? { onBehalfOf: caller.author.onBehalfOf } : {}),
      };

      const mcpDb = c.env.STUDIO_DB;
      await ensureStudioD1Schema(mcpDb);
      /** The call's row in the log; a read leaves none. */
      const recordCall = (status: string, details: Record<string, unknown>) =>
        recordedAfter(async () => {
          if (mode === "read" || authzOrgId === null) return;
          await recordStudioAuditLog(c.env.STUDIO_DB, {
            orgId: authzOrgId,
            projectId: targetProject ?? null,
            actorType: author.type,
            actorId: author.id,
            action: `mcp.${name}`,
            status,
            details: { ...details, ...(author.client ? { client: author.client } : {}) },
          });
        });
      let toolResult: { text: string; isError: boolean };
      try {
        toolResult = await tool.run(
          {
            db: mcpDb,
            catalog,
            blueprint: holdRevertTo(blueprintClient, approvedRevision),
            author,
            studioRequest,
            ...(targetProject !== undefined ? { scopeProject: targetProject } : {}),
            baseUrl: origin,
            // AD-V8: keyed on the verified caller kind; a Studio session user is the reviewer and is not gated.
            reviewRequired: caller.kind !== "session",
            ...(authzOrgId !== null
              ? {
                  hasLiveProduction: (project: string) => projectHasLiveProduction(c.env, authzOrgId as string, project),
                }
              : {}),
          },
          checked.value,
        );
      } catch (error) {
        const outOfScope = error instanceof ProjectOutOfScopeError;
        // What it did before it threw is not known here. The error's own words stay in the server's log.
        const logged = await recordCall(outOfScope ? "forbidden" : "failed", { isError: true, code: outOfScope ? "FORBIDDEN_PROJECT" : "TOOL_FAILED" });
        // AD-V8: a revert that threw after its approval was consumed gives the approval back for the same retry.
        if (mcpRevertLease) {
          await releaseApproval(c.env.STUDIO_DB, caller, { ...mcpRevertLease, reason: "the revert threw" }, { inbox: inboxTargetOf(c) });
        }
        if (outOfScope) {
          return Response.json(refusedCall(id, { code: "FORBIDDEN_PROJECT", message: error.message, ...logged }), { status: 403 });
        }
        if (isOwnerDeleted(error)) return Response.json(refusedCall(id, { ...OWNER_DELETED, ...logged }), { status: 410 }); // Story 16.8
        const failed = await failedCall(id, error, logged);
        return Response.json(failed.body, { status: failed.status });
      }

      // AD-V8: a revert that failed after its approval was consumed gives the approval back for the same retry.
      if (mcpRevertLease && toolResult.isError) {
        await releaseApproval(c.env.STUDIO_DB, caller, { ...mcpRevertLease, reason: "the revert failed" }, { inbox: inboxTargetOf(c) });
      }

      // Story 8.14 review: an agent's suggested change made here goes to the blueprint directly, not through the proposals
      // route, so the project.proposal.create row that route writes for a suggestion is written here, in the same shape.
      let suggestion: { notRecorded?: true } = {};
      if (name === "apply_ops" && !toolResult.isError && authzOrgId !== null && targetProject !== undefined) {
        const proposed = (() => {
          try {
            return JSON.parse(toolResult.text) as { proposalId?: unknown; revision?: unknown };
          } catch {
            return null;
          }
        })();
        if (proposed && typeof proposed.proposalId === "string" && proposed.proposalId.length > 0) {
          suggestion = await recordedAfter(() =>
            recordStudioAuditLog(c.env.STUDIO_DB, {
              orgId: authzOrgId,
              projectId: targetProject,
              actorType: author.type,
              actorId: author.id,
              action: "project.proposal.create",
              status: "succeeded",
              details: {
                httpStatus: 200,
                proposalId: proposed.proposalId,
                baseRevision: typeof proposed.revision === "number" ? proposed.revision : null,
                ...(author.client ? { client: author.client } : {}),
              },
            }),
          );
        }
      }

      const logged = await recordCall(toolResult.isError ? "refused" : "succeeded", { isError: toolResult.isError });
      const unlogged = suggestion.notRecorded || logged.notRecorded;

      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          // The tool's own answer stays first and as it is; a second text says that the log misses this call.
          content: [toolResult.text, ...(unlogged ? [toolResult.isError ? CALL_NOT_LOGGED : CHANGE_NOT_LOGGED] : [])].map((text) => ({ type: "text", text })),
          ...(toolResult.isError ? { isError: true } : {}),
        },
      });
    }

    return Response.json({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method.slice(0, 100)}` },
    });
  };

  router.post("/mcp", handleStudioMcp);
  router.post("/api/mcp", handleStudioMcp);
  // Story R55: one POST endpoint with no server-to-client stream or sessions, so GET (the SSE stream) and DELETE (session
  // end) are 405, as packages/mcp-server answers them; a client then carries on over POST alone. The caller is checked
  // first, so an unauthenticated request gets the same 401 as every other control-plane route.
  const mcpMethodNotAllowed = async (c: { req: { raw: Request }; env: StudioApiEnv }) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: resolved.error.message, data: resolved.error } }), {
        status: 401,
        headers: { "content-type": "application/json", "www-authenticate": 'Bearer realm="mcp"' },
      });
    }
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  };
  router.get("/mcp", mcpMethodNotAllowed);
  router.delete("/mcp", mcpMethodNotAllowed);
  router.get("/api/mcp", mcpMethodNotAllowed);
  router.delete("/api/mcp", mcpMethodNotAllowed);

  return router;
}
