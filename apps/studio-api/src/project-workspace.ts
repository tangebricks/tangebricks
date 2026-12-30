// Issue #218: which of a project's workspaces a run or a connection may name, moved from index.ts.
import { STUDIO_PREVIEW_WORKSPACE } from "./preview-workspace.ts";
import type { D1Like } from "@tangebricks/sdk";
import { projectOwnsWorkspace } from "./telemetry-scope.ts";
import { workspaceHasBrowsableData } from "../../../packages/deploy/src/worker/data-browser.ts";
import { isTenantWorkspaceId } from "@tangebricks/runtime";

/**
 * The workspace a Studio run, `/run` or Test Step uses (story 1.17). None named: STUDIO_PREVIEW_WORKSPACE. A named one
 * (trimmed, and a tenant workspace id) must be one of the project's own preview workspaces: the preview workspace, a
 * workspace present in the project's OWN preview data store (its active sandbox database), or one the project's own runs
 * already name. A shared `env.DB` (every project's rows in one database) is never consulted: without a store of its own,
 * only the preview workspace and the project's own px_runs count. A malformed id is
 * 400 BAD_WORKSPACE; any other workspace is 403 WORKSPACE_NOT_IN_PROJECT; either way before anything is signed or run.
 */
export async function resolveProjectPreviewWorkspace(params: {
  studioDb: D1Like;
  /**
   * The project's own data stores (resolveProjectDataStore): its preview store, and for a test run its test store too
   * (story 11.25). Null entries are stores it does not have. Never a shared database.
   */
  projectDataDbs: ReadonlyArray<D1Like | null>;
  project: string;
  requested: unknown;
}): Promise<{ ok: true; workspaceId: string } | { ok: false; response: Response }> {
  if (params.requested === undefined || params.requested === null) return { ok: true, workspaceId: STUDIO_PREVIEW_WORKSPACE };
  const refuse = () => ({
    ok: false as const,
    response: Response.json(
      {
        error: {
          code: "WORKSPACE_NOT_IN_PROJECT",
          message: "workspaceId must be this project's preview workspace or a workspace in the project's own preview data.",
        },
      },
      { status: 403 },
    ),
  });
  const ws = typeof params.requested === "string" ? params.requested.trim() : "";
  if (!ws || !isTenantWorkspaceId(ws)) {
    // A malformed id is the caller's error (400, as the runtime would answer); nothing is signed or run either way.
    return {
      ok: false,
      response: Response.json(
        {
          error: {
            code: "BAD_WORKSPACE",
            message: "workspaceId must be a tenant workspace id (letters, digits, _ and -, up to 64, no double underscore).",
          },
        },
        { status: 400 },
      ),
    };
  }
  if (ws === STUDIO_PREVIEW_WORKSPACE) return { ok: true, workspaceId: ws };
  // The cheap indexed px_runs check first; the per-table scan of the project's own store only when it fails.
  if (await projectOwnsWorkspace(params.studioDb, params.project, ws)) return { ok: true, workspaceId: ws };
  for (const store of params.projectDataDbs) {
    if (store && (await workspaceHasBrowsableData(store, ws).catch(() => false))) return { ok: true, workspaceId: ws };
  }
  return refuse();
}

/**
 * The workspace a Case-A connection is stored under (story 1.17): none named (or `default`) is the project-shared
 * `default` bucket; any other is trimmed and must pass the same preview-workspace check as the run paths (400 for a
 * malformed id, 403 for a workspace that is not the project's).
 */
export async function resolveConnectionWorkspace(params: {
  studioDb: D1Like;
  projectDataDbs: ReadonlyArray<D1Like | null>;
  project: string;
  requested: unknown;
}): Promise<{ ok: true; workspaceId: string } | { ok: false; response: Response }> {
  const requested = typeof params.requested === "string" ? params.requested.trim() : params.requested;
  if (requested === undefined || requested === null || requested === "" || requested === "default") {
    return { ok: true, workspaceId: "default" };
  }
  return resolveProjectPreviewWorkspace({ ...params, requested });
}
