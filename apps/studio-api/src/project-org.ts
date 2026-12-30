// Which organization a project belongs to, for the routes that take both: the organization from the path and the project
// from the body. `projects.org_id` is the only source of a project's organization. The routes under
// /api/projects/:project do not need this: authorizeProjectAccess (auth.ts) reads the organization from the same row.
import type { D1Like } from "@tangebricks/sdk";

/**
 * SQL condition: the project_environments row is recorded under the organization its project belongs to. Every read of
 * that table by project asks for it, so a row whose two organizations differ is read by neither.
 */
export const ENVIRONMENT_OF_PROJECT_ORG =
  "EXISTS (SELECT 1 FROM projects WHERE projects.project_id = project_environments.project_id AND projects.org_id = project_environments.org_id)";

/** The same for a row of the deployment history: one of another organization is not shown, and never rolled back to. */
export const DEPLOYMENT_OF_PROJECT_ORG =
  "EXISTS (SELECT 1 FROM projects WHERE projects.project_id = deployments.project_id AND projects.org_id = deployments.org_id)";

export type ProjectOrgRefusal = { status: 403 | 404 | 409; error: { code: string; message: string } };

/** Why `orgId` may not name `projectId` in an event it records, or null. A project with no row yet may be named. */
export async function refuseOtherOrgProject(db: D1Like, orgId: string, projectId: string): Promise<ProjectOrgRefusal | null> {
  const row = await db.prepare("SELECT org_id FROM projects WHERE project_id = ? LIMIT 1").bind(projectId).first<{ org_id: string }>();
  return row && row.org_id !== orgId ? otherOrgProject() : null;
}

function otherOrgProject(): ProjectOrgRefusal {
  return { status: 403, error: { code: "FORBIDDEN_PROJECT", message: "Project belongs to another organization or token" } };
}

/**
 * Why `orgId` may not connect a Cloudflare account to `projectId`, or null. The project must exist, because its
 * environments are stored under it. A project whose saved environments are recorded under a different organization is
 * refused too: nothing here changes such a row.
 */
export async function refuseConnectingProject(db: D1Like, orgId: string, projectId: string): Promise<ProjectOrgRefusal | null> {
  const row = await db
    .prepare(
      `SELECT org_id, EXISTS (SELECT 1 FROM project_environments e WHERE e.project_id = projects.project_id AND e.org_id <> projects.org_id) AS mismatched
       FROM projects WHERE project_id = ? LIMIT 1`,
    )
    .bind(projectId)
    .first<{ org_id: string; mismatched: number }>();
  if (!row) return { status: 404, error: { code: "PROJECT_NOT_FOUND", message: `Project "${projectId}" not found` } };
  if (row.org_id !== orgId) return otherOrgProject();
  if (Number(row.mismatched) === 1) {
    return {
      status: 409,
      error: {
        code: "ENVIRONMENT_ORG_CONFLICT",
        message: `The saved deploy environments of project "${projectId}" are recorded under a different organization, so Studio does not use them. An owner of this organization can remove them and connect Cloudflare again: GET /api/projects/${projectId}/environment-repair says what is lost, POST there does it.`,
      },
    };
  }
  return null;
}
