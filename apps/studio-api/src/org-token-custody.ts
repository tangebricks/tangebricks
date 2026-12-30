// Issue #218: who may use an organization's Cloudflare tokens. Every org-level route about tokens, connected projects,
// onboarding and environments asks here.
import { refuseMcpTokenOnOrgRoute } from "./auth.ts";
import type { StudioCaller, StudioOrgRole } from "./auth.ts";
import type { StudioApiEnv } from "./blueprint-do.ts";
import { organizationSuspended } from "./suspensions.ts";

export async function authorizeOrgTokenCustody(
  db: StudioApiEnv["STUDIO_DB"],
  caller: StudioCaller,
  orgId: string,
  mode: "read" | "connect",
  options: { allowMcpToken?: boolean } = {},
): Promise<{ ok: true; role: StudioOrgRole } | { ok: false; status: 403; error: { code: string; message: string } }> {
  // Story 16: org-level routes (cloudflare-tokens, onboarding, environments overview) are for signed-in people; an MCP
  // token is bound to one project.
  if (caller.kind === "mcp_token" && !options.allowMcpToken) {
    return { ok: false, status: 403, error: refuseMcpTokenOnOrgRoute(caller)! };
  }
  if (caller.kind === "mcp_token" && caller.orgId !== orgId) {
    return {
      ok: false,
      status: 403,
      error: {
        code: "FORBIDDEN_ORG",
        message: "Access denied: MCP token is scoped to another organization",
      },
    };
  }

  if (caller.kind === "session" && caller.suspendedOrgs?.includes(orgId)) return { ok: false, status: 403, error: organizationSuspended() };

  const memberRow = await db
    .prepare("SELECT role FROM studio_org_members WHERE org_id = ? AND user_id = ? LIMIT 1")
    .bind(orgId, caller.userId)
    .first<{ role: StudioOrgRole }>();

  const role = memberRow?.role ?? (caller.kind === "mcp_token" ? caller.orgRole : null);

  if (!role) {
    return {
      ok: false,
      status: 403,
      error: {
        code: "FORBIDDEN_ORG",
        message: "Caller is not a member of this organization",
      },
    };
  }

  if (mode === "read") {
    if (caller.kind === "mcp_token") {
      const hasReadOrConnect = caller.scopes.includes("read") || caller.scopes.includes("connect");
      if (!hasReadOrConnect) {
        return {
          ok: false,
          status: 403,
          error: {
            code: "INSUFFICIENT_SCOPE",
            message: "MCP token requires 'read' or 'connect' scope",
          },
        };
      }
    }
    return { ok: true, role };
  }

  const isEditorOrHigher = role === "owner" || role === "admin" || role === "builder";
  if (!isEditorOrHigher) {
    return {
      ok: false,
      status: 403,
      error: {
        code: "FORBIDDEN_ROLE",
        message: "Requires role >= editor (owner, admin, or builder) to manage Cloudflare tokens",
      },
    };
  }

  if (caller.kind === "mcp_token") {
    const hasConnectScope = caller.scopes.includes("connect");
    if (!hasConnectScope) {
      return {
        ok: false,
        status: 403,
        error: {
          code: "INSUFFICIENT_SCOPE",
          message: "MCP token requires 'connect' scope to manage Cloudflare tokens",
        },
      };
    }
  }

  return { ok: true, role };
}

/** Story 11.11: why a stored token cannot be used (TOKEN_NOT_ACTIVE's message). */
export function tokenNotActiveMessage(meta: { pending?: true }): string {
  return meta.pending ? "That Cloudflare token has not passed its permission check yet" : "That Cloudflare token is revoked or expired";
}
