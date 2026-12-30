// Issue #218: what a project's telemetry routes may read and write: the scope of a read, the workspaces a project owns, and
// the answer to a write that is refused.
import { STUDIO_PREVIEW_WORKSPACE } from "./preview-workspace.ts";
import type { D1Like } from "@tangebricks/sdk";
import { TelemetryWriteRefusedError, ensureTelemetryTables } from "@tangebricks/telemetry";
import type { TelemetryIdClaim, TelemetryScope } from "@tangebricks/telemetry";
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

const ID_COLUMN = { px_runs: "run_id", px_step_events: "event_id", px_logs: "log_id" } as const;

/** The same id named twice in one payload for different workspaces, or null: the second would be refused half-way. */
export function idNamedTwice(claims: readonly TelemetryIdClaim[]): TelemetryIdClaim | null {
  const seen = new Map<string, string | null>();
  for (const claim of claims) {
    const key = `${claim.table} ${claim.id}`;
    if (seen.has(key) && seen.get(key) !== claim.workspaceId) return claim;
    seen.set(key, claim.workspaceId);
  }
  return null;
}

/**
 * Story 14.37: asked once the rows of a report are written. A project deleted while they were being written may have been
 * emptied before the last of them, and its name may be another project's by now: the rows are taken out again and the report
 * is answered 404. Null when the project is still the one that reported.
 */
export async function refuseReportOfGoneProject(
  db: D1Like,
  project: string,
  reporter: HeldProject | null,
  written: { rows: readonly TelemetryIdClaim[] } | { /** A run made by Studio itself: all its rows. */ run: unknown },
): Promise<Response | null> {
  if (await reporter?.stillThere()) return null;
  const removals =
    "rows" in written
      ? written.rows.map(({ table, id, workspaceId }) =>
          db.prepare(`DELETE FROM ${table} WHERE project_id = ? AND ${ID_COLUMN[table]} = ? AND workspace_id IS ?`).bind(project, id, workspaceId),
        )
      : typeof written.run === "string"
        ? Object.keys(ID_COLUMN).map((table) => db.prepare(`DELETE FROM ${table} WHERE project_id = ? AND run_id = ?`).bind(project, written.run))
        : [];
  if (removals.length > 0) await db.batch(removals);
  const { status, error } = projectRemoved(project);
  return Response.json({ error }, { status });
}

/**
 * Writes a report's rows and then asks the above, also when a write failed after others were stored. `rows` is read after the
 * writes, so a row may be added to it as it is written. Null when the rows are the project's to keep.
 */
export async function writeReport(
  db: D1Like,
  project: string,
  reporter: HeldProject | null,
  rows: readonly TelemetryIdClaim[],
  write: () => Promise<void>,
): Promise<Response | null> {
  const check = () => refuseReportOfGoneProject(db, project, reporter, { rows });
  let refused: Response | null;
  try {
    refused = await refusedWriteAs409(write);
  } catch (error) {
    const gone = await check();
    if (gone) return gone;
    throw error;
  }
  return (await check()) ?? refused;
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
