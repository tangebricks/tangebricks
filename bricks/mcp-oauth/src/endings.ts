import type { AppMcpAuditRecorder, D1Like } from "./types.ts";

/** Why a connection ended without the person ending it. */
export type EndReason =
  "code_used_again" | "refresh_token_used_again" | "failed_exchange" | "expired" | "no_longer_allowed" | "ended_by_client" | "not_recorded";

export interface EndedGrant {
  id: string;
  workspaceId: string;
  userId: string;
  reason: EndReason;
}

/** Puts an ending in the audit trail. Best effort: the connection is over already, and a failing trail must not bring it back. */
export async function recordEnding(audit: AppMcpAuditRecorder, db: D1Like, ended: EndedGrant | null | undefined): Promise<void> {
  if (!ended) return;
  try {
    await audit.record(db, ended.workspaceId, {
      actorId: `apikey:${ended.id}`,
      action: "mcp.app_disconnected",
      targetType: "mcp_connection",
      targetId: ended.id,
      metadata: { grantId: ended.id, userId: ended.userId, reason: ended.reason },
    });
  } catch (error) {
    console.error("mcp-oauth: a connection ended but was not recorded:", error);
  }
}
