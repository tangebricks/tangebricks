// Test-only: the secrets a project's deployed app holds (story 14.37), made for the organization that has the project.
import { projectSecrets } from "../src/project-signing.ts";
import type { ProjectSecrets } from "../src/project-signing.ts";
import type { StudioApiEnv } from "../src/index.ts";

export async function secretsOfProject(env: StudioApiEnv, project: string): Promise<ProjectSecrets> {
  const row = await env.STUDIO_DB.prepare("SELECT org_id FROM projects WHERE project_id = ?").bind(project).first<{ org_id: string }>();
  if (!row) throw new Error(`no project ${project}`);
  return (await projectSecrets(env, project, row.org_id))!;
}
