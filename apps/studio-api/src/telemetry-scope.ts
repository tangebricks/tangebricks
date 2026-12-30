// Issue #218: what a project's telemetry routes may read and write: the scope of a read, the workspaces a project owns, and
// the answer to a write that is refused.
import { STUDIO_PREVIEW_WORKSPACE } from "./preview-workspace.ts";
import type { D1Like } from "@tangebricks/sdk";
import { TelemetryWriteRefusedError, ensureTelemetryTables } from "@tangebricks/telemetry";
import type { TelemetryScope } from "@tangebricks/telemetry";

/**
 * The scope of every telemetry read in Studio (story 1.4): the project the caller is authorised for, and, when the caller
 * names one, a workspace inside it. STUDIO_DB holds every project's telemetry; nothing outside the project is returned.
 */
export function studioTelemetryScope(project: string, workspaceId?: string | null): TelemetryScope {
  const ws = typeof workspaceId === "string" ? workspaceId.trim() : "";
  return { projectId: project, ...(ws && ws !== "all" ? { workspaceId: ws } : {}) };
}

/**
 * Whether `workspaceId` is one of this project's own workspaces (story 1.4): Studio's preview workspace, or a workspace
 * the project's own telemetry already names (rows Studio stamped with the project after authorising it).
 */
export async function projectOwnsWorkspace(db: D1Like, project: string, workspaceId: string): Promise<boolean> {
  if (workspaceId === STUDIO_PREVIEW_WORKSPACE) return true;
  await ensureTelemetryTables(db);
  const row = await db
    // Story 16.9: runs go with time. A connection was saved for the workspace only after this check, so it says the same.
    .prepare(
      `SELECT 1 AS hit WHERE EXISTS (SELECT 1 FROM px_runs WHERE project_id = ?1 AND workspace_id = ?2)
          OR EXISTS (SELECT 1 FROM px_connections WHERE project_id = ?1 AND workspace_id = ?2)`,
    )
    .bind(project, workspaceId)
    .first<{ hit: number }>();
  return Boolean(row);
}

/** 409 ID_COLLISION: a payload id is held by another workspace or project, so nothing of the payload was written. */
export const idCollisionResponse = (claim: { table: string; id: string }) =>
  Response.json(
    {
      error: {
        code: "ID_COLLISION",
        message: `${claim.table} id "${claim.id}" is held by another workspace or project; nothing was written.`,
      },
    },
    { status: 409 },
  );

/** Runs a group of telemetry writes, answering 409 for a refused write instead of letting it become a 500. */
export async function refusedWriteAs409(write: () => Promise<void>): Promise<Response | null> {
  try {
    await write();
    return null;
  } catch (error) {
    if (error instanceof TelemetryWriteRefusedError) {
      return Response.json(
        { error: { code: error.kind === "ID_COLLISION" ? "ID_COLLISION" : "TELEMETRY_WRITE_REFUSED", message: error.message } },
        { status: error.kind === "ID_COLLISION" ? 409 : 400 },
      );
    }
    throw error;
  }
}
