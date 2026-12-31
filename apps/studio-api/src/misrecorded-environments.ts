// Issue #218: a project's environments and those recorded under another organization (story 14.26), moved from routes/environment-repair.ts.
import type { D1Like } from "@tangebricks/sdk";
import { savedEnvironments, savedEnvironmentsStatement } from "./security/token-vault.ts";

export const misrecordedStatement = (db: D1Like, project: string, orgId: string) =>
  db.prepare("SELECT env_name FROM project_environments WHERE project_id = ? AND org_id <> ? ORDER BY env_name").bind(project, orgId);

/** The project's environments, and the names of those Studio does not use until they are repaired, in one round trip. */
export async function readEnvironmentsAndRepair(db: D1Like, project: string, orgId: string) {
  const [saved, other] = await db.batch([savedEnvironmentsStatement(db, { orgId, projectId: project }), misrecordedStatement(db, project, orgId)]);
  const toRepair = ((other?.results ?? []) as Array<{ env_name: string }>).map((row) => row.env_name);
  return {
    environments: savedEnvironments((saved?.results ?? []) as Parameters<typeof savedEnvironments>[0]),
    repair: toRepair.length > 0 ? { environmentsToRepair: toRepair } : {},
  };
}
