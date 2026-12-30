// Issue #218: what a project's telemetry routes may read and write: the scope of a read, the workspaces a project owns, and
// the answer to a write that is refused.
import { STUDIO_PREVIEW_WORKSPACE } from "./preview-workspace.ts";
import type { D1Like } from "@tangebricks/sdk";
import { TelemetryWriteRefusedError, ensureTelemetryTables } from "@tangebricks/telemetry";
import type { TelemetryScope } from "@tangebricks/telemetry";
import { projectRemoved } from "./project-claim.ts";
import type { HeldProject } from "./project-signing.ts";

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
    .prepare("SELECT 1 AS hit FROM px_runs WHERE project_id = ?1 AND workspace_id = ?2 LIMIT 1")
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

/**
 * Story 14.37: asked once the rows of a report are written. A project deleted while they were being written may have been
 * emptied before the last of them, and its name may be another project's by now: the rows are taken out again and the report
 * is answered 404. Null when the project is still the one that reported.
 */
export async function refuseReportOfGoneProject(
  db: D1Like,
  project: string,
  reporter: HeldProject | null,
  written: {
    runs?: readonly string[];
    events?: readonly string[];
    logs?: readonly string[];
    /** Runs made by Studio itself: all their rows. */ wholeRuns?: readonly unknown[];
  },
): Promise<Response | null> {
  if (await reporter?.stillThere()) return null;
  const whole = (written.wholeRuns ?? []).filter((id) => typeof id === "string");
  const remove = (table: string, column: string, ids: readonly string[]) =>
    ids.map((id) => db.prepare(`DELETE FROM ${table} WHERE project_id = ? AND ${column} = ?`).bind(project, id));
  const removals = [
    ...["px_runs", "px_step_events", "px_logs"].flatMap((table) => remove(table, "run_id", whole)),
    ...remove("px_runs", "run_id", written.runs ?? []),
    ...remove("px_step_events", "event_id", written.events ?? []),
    ...remove("px_logs", "log_id", written.logs ?? []),
  ];
  if (removals.length > 0) await db.batch(removals);
  const { status, error } = projectRemoved(project);
  return Response.json({ error }, { status });
}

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
